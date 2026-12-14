<?php
declare(strict_types=1);

namespace App\Models;

use App\Core\Model;
use App\Core\Database;

class Category extends Model
{
    protected static string $table = 'categories';
    // categories.status 列保留（历史 schema 兼容），但没有读取/切换入口，不再写入。
    protected static array $fillable = ['name', 'slug', 'description', 'parent_id', 'sort_order'];

    /**
     * 请求级按 id 缓存。
     *
     * 列表接口的每张图都要取分类名（imagePayload → Image::category()），
     * 无缓存时 100 条/页 = 100 次主键查询。与 StorageProfile::rowCache 同款做法。
     *
     * @var array<int, self|null>
     */
    private static array $byIdCache = [];

    public static function find(int|string $id): ?static
    {
        $key = (int) $id;
        if ($key <= 0) {
            return parent::find($id);
        }
        if (array_key_exists($key, self::$byIdCache)) {
            return self::$byIdCache[$key];
        }
        return self::$byIdCache[$key] = parent::find($id);
    }

    public function children(): array
    {
        return self::childrenRowsOf((int) $this->id, true);
    }

    /**
     * parent_id 为 NULL 表示顶层（FK 用 ON DELETE SET NULL），故 0 也映射到 IS NULL。
     *
     * @return array<int, array<string, mixed>|self>
     */
    private static function childrenRowsOf(?int $parentId, bool $asModels = false): array
    {
        $isRoot = ($parentId === null || $parentId === 0);
        $sql = "SELECT * FROM `categories` WHERE "
            . ($isRoot ? "(`parent_id` IS NULL OR `parent_id` = 0)" : "`parent_id` = ?")
            . " ORDER BY `sort_order` ASC, `id` ASC";

        $stmt = Database::getInstance()->prepare($sql);
        $stmt->execute($isRoot ? [] : [$parentId]);
        $rows = $stmt->fetchAll(\PDO::FETCH_ASSOC);

        return $asModels ? array_map(fn($row) => self::hydrate($row), $rows) : $rows;
    }

    /** 一次取全表按 parent_id 分组；树遍历只走内存，避免逐层查询（N+1）。 */
    private static function rowsByParent(bool $activeOnly = false): array
    {
        $stmt = Database::getInstance()->query(
            "SELECT * FROM `categories`"
            . ($activeOnly ? " WHERE `status` = 'active'" : '')
            . " ORDER BY `sort_order` ASC, `id` ASC"
        );
        $map = [];
        foreach ($stmt->fetchAll(\PDO::FETCH_ASSOC) as $row) {
            $map[(int) ($row['parent_id'] ?? 0)][] = $row;
        }
        return $map;
    }

    /**
     * 对外分类树：只出契约里承诺的字段，并过滤停用分类。
     *
     * 与后台用的 getTree() 分开是故意的 —— 后台要 status / sort_order / 时间戳，
     * 而 API 一旦把整行 SELECT * 吐出去，这些内部字段就变成删不掉的兼容包袱，
     * 且停用分类会继续被 category= 选中。两份树各自演化，比一份两头迁就干净。
     */
    public static function publicTree(): array
    {
        return self::buildPublicTree(self::rowsByParent(true));
    }

    private static function buildPublicTree(array $map, int $parentId = 0, int $depth = 0): array
    {
        if ($depth > 20) return [];

        $tree = [];
        foreach ($map[$parentId] ?? [] as $cat) {
            $tree[] = [
                'id'          => (int) $cat['id'],
                'name'        => (string) $cat['name'],
                'slug'        => (string) $cat['slug'],
                'description' => $cat['description'] !== null && $cat['description'] !== ''
                    ? (string) $cat['description']
                    : null,
                'parent_id'   => $cat['parent_id'] !== null ? (int) $cat['parent_id'] : null,
                'children'    => self::buildPublicTree($map, (int) $cat['id'], $depth + 1),
            ];
        }
        return $tree;
    }

    public static function getTree(?int $parentId = null, int $depth = 0): array
    {
        return self::buildTree(self::rowsByParent(), (int) $parentId, $depth);
    }

    /** 脏数据里 parent_id 自引用环的硬停。 */
    private static function buildTree(array $map, int $parentId, int $depth): array
    {
        if ($depth > 20) return [];

        $tree = [];
        foreach ($map[$parentId] ?? [] as $cat) {
            $node = $cat;
            $node['children'] = self::buildTree($map, (int) $cat['id'], $depth + 1);
            $tree[] = $node;
        }
        return $tree;
    }

    public static function getFlatTree(?int $parentId = null, int $depth = 0): array
    {
        $result = [];
        self::walkFlat(self::rowsByParent(), (int) $parentId, $depth, $result);
        return $result;
    }

    private static function walkFlat(array $map, int $parentId, int $depth, array &$result): void
    {
        if ($depth > 20) return;

        foreach ($map[$parentId] ?? [] as $row) {
            $cat = self::hydrate($row);
            $cat->depth = $depth;
            $cat->prefix = str_repeat('-- ', $depth);
            $result[] = $cat;
            self::walkFlat($map, (int) $row['id'], $depth + 1, $result);
        }
    }

    public static function getBySlug(string $slug): ?self
    {
        return self::firstWhere('slug', $slug);
    }

    public function getSlug(): string
    {
        return $this->slug;
    }

    private const MAX_DELETE_DEPTH = 20;

    public function delete(): bool
    {
        $result = $this->deleteSubtree(0, true);
        // 整棵子树已物理删除，请求级缓存必须失效，否则同请求内的后续读取会拿到已删对象。
        self::$byIdCache = [];
        return $result;
    }

    /**
     * 子树递归删除，整体包在一个事务里（中途失败回滚，不留半删状态）。
     *
     * @throws \RuntimeException 深度超限（多为 parent_id 环）。
     */
    private function deleteSubtree(int $depth, bool $outermost): bool
    {
        if ($depth > self::MAX_DELETE_DEPTH) {
            throw new \RuntimeException(
                '分类层级过深（超过 ' . self::MAX_DELETE_DEPTH . ' 层），或存在 parent_id 环；已中止删除以保护数据。'
            );
        }
        $db = Database::getInstance();
        if ($outermost) {
            $db->beginTransaction();
        }
        try {
            foreach ($this->children() as $child) {
                $child->deleteSubtree($depth + 1, false);
            }
            $stmt = $db->prepare("UPDATE `images` SET `category_id` = NULL WHERE `category_id` = ?");
            $stmt->execute([$this->id]);
            $result = parent::delete();
            if ($outermost) {
                $db->commit();
            }
            return $result;
        } catch (\Throwable $e) {
            if ($outermost && $db->inTransaction()) {
                $db->rollBack();
            }
            throw $e;
        }
    }
}
