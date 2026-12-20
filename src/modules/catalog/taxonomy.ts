import { Injectable } from '@nestjs/common';

import { imageAsset, optional, seoMeta } from '../../contract/mappers.js';
import type {
  Attribute,
  Category,
  CategoryAttribute,
  CategoryBreadcrumb,
  CategoryDetail,
  CategoryNode,
} from '../../contract/types/index.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

export interface CategoryRecord {
  id: string;
  parentId: string | null;
  slug: string;
  path: string;
  name: string;
  description: string | null;
  image: unknown;
  position: number;
  isActive: boolean;
  isFeatured: boolean;
  isPetType: boolean;
  seoTitle: string | null;
  seoDescription: string | null;
  /** Own attribute config, by position. */
  attributes: CategoryAttribute[];
}

export type EffectiveAttribute = CategoryAttribute & { attribute: Attribute };

/**
 * The category tree and attribute definitions (small, admin-managed), loaded once per request.
 * "Visible" categories are active, not deleted, and every ancestor is visible too; products in
 * any other category are hidden from the shop.
 */
export class Taxonomy {
  readonly attributes: Attribute[];
  readonly attributeById: Map<string, Attribute>;
  readonly attributeByCode: Map<string, Attribute>;
  /** Visible categories in tree pre-order (siblings by position). */
  readonly visible: CategoryRecord[];
  private readonly byId: Map<string, CategoryRecord>;
  private readonly byPath: Map<string, CategoryRecord>;
  private readonly bySlug: Map<string, CategoryRecord>;
  private readonly children: Map<string | null, CategoryRecord[]>;
  private readonly order: Map<string, number>;

  constructor(categories: CategoryRecord[], attributes: Attribute[]) {
    this.attributes = attributes;
    this.attributeById = new Map(attributes.map((a) => [a.id, a]));
    this.attributeByCode = new Map(attributes.map((a) => [a.code, a]));

    const allChildren = new Map<string | null, CategoryRecord[]>();
    for (const category of categories) {
      const list = allChildren.get(category.parentId) ?? [];
      list.push(category);
      allChildren.set(category.parentId, list);
    }
    for (const list of allChildren.values()) {
      list.sort((a, b) => a.position - b.position || a.slug.localeCompare(b.slug));
    }

    // Pre-order walk from the roots, through active categories only.
    this.visible = [];
    this.children = new Map();
    const walk = (parentId: string | null) => {
      const visibleChildren = (allChildren.get(parentId) ?? []).filter((c) => c.isActive);
      this.children.set(parentId, visibleChildren);
      for (const child of visibleChildren) {
        this.visible.push(child);
        walk(child.id);
      }
    };
    walk(null);

    this.byId = new Map(this.visible.map((c) => [c.id, c]));
    this.byPath = new Map(this.visible.map((c) => [c.path, c]));
    this.bySlug = new Map(this.visible.map((c) => [c.slug, c]));
    this.order = new Map(this.visible.map((c, index) => [c.id, index]));
  }

  get visibleIds(): string[] {
    return this.visible.map((c) => c.id);
  }

  category(id: string): CategoryRecord | undefined {
    return this.byId.get(id);
  }

  categoryBySlug(slug: string): CategoryRecord | undefined {
    return this.bySlug.get(slug);
  }

  categoryByPath(path: string): CategoryRecord | undefined {
    return this.byPath.get(path);
  }

  /** Pre-order index (the frontend mock's array order). */
  orderOf(id: string): number {
    return this.order.get(id) ?? Number.MAX_SAFE_INTEGER;
  }

  /** Root … category. */
  ancestors(category: CategoryRecord): CategoryRecord[] {
    const chain: CategoryRecord[] = [];
    let current: CategoryRecord | undefined = category;
    while (current) {
      chain.unshift(current);
      current = current.parentId ? this.byId.get(current.parentId) : undefined;
    }
    return chain;
  }

  /** The category and all its visible descendants. */
  descendantIds(category: CategoryRecord): string[] {
    const ids: string[] = [];
    const walk = (id: string) => {
      ids.push(id);
      for (const child of this.children.get(id) ?? []) walk(child.id);
    };
    walk(category.id);
    return ids;
  }

  childrenOf(category: CategoryRecord | null): CategoryRecord[] {
    return this.children.get(category?.id ?? null) ?? [];
  }

  breadcrumbs(category: CategoryRecord): CategoryBreadcrumb[] {
    return this.ancestors(category).map((c) => this.breadcrumb(c));
  }

  breadcrumb(category: CategoryRecord): CategoryBreadcrumb {
    return { id: category.id, slug: category.slug, name: category.name, path: category.path };
  }

  /** Own + inherited attribute config; a descendant's setting overrides its ancestor's. */
  effectiveAttributes(category: CategoryRecord): EffectiveAttribute[] {
    const merged = new Map<string, CategoryAttribute>();
    for (const c of this.ancestors(category)) {
      for (const ca of c.attributes) merged.set(ca.attributeId, ca);
    }
    return [...merged.values()].flatMap((ca, position) => {
      const attribute = this.attributeById.get(ca.attributeId);
      return attribute ? [{ ...ca, position, attribute }] : [];
    });
  }

  toCategory(category: CategoryRecord): Category {
    const image = imageAsset(category.image);
    const seo = seoMeta(category.seoTitle, category.seoDescription);
    return {
      id: category.id,
      parentId: category.parentId,
      slug: category.slug,
      name: category.name,
      ...optional('description', category.description),
      ...optional('image', image),
      attributes: category.attributes.map((ca) => ({ ...ca })),
      position: category.position,
      isActive: category.isActive,
      isFeatured: category.isFeatured,
      isPetType: category.isPetType,
      ...optional('seo', seo),
    };
  }

  /** GET /categories: by position, ties in tree order (like the mock's stable sort). */
  list(): Category[] {
    return [...this.visible]
      .sort((a, b) => a.position - b.position || this.orderOf(a.id) - this.orderOf(b.id))
      .map((c) => this.toCategory(c));
  }

  tree(parent: CategoryRecord | null = null): CategoryNode[] {
    return this.childrenOf(parent).map((c) => ({ ...this.toCategory(c), children: this.tree(c) }));
  }

  detail(category: CategoryRecord): CategoryDetail {
    return {
      ...this.toCategory(category),
      path: category.path,
      breadcrumbs: this.breadcrumbs(category),
      children: this.childrenOf(category).map((c) => this.toCategory(c)),
      effectiveAttributes: this.effectiveAttributes(category),
    };
  }
}

@Injectable()
export class TaxonomyService {
  constructor(private readonly prisma: PrismaService) {}

  async load(): Promise<Taxonomy> {
    const [categories, attributes] = await Promise.all([
      this.prisma.category.findMany({
        where: { deletedAt: null },
        include: { attributes: { orderBy: [{ position: 'asc' }, { attributeId: 'asc' }] } },
      }),
      this.prisma.attribute.findMany({
        orderBy: [{ position: 'asc' }, { code: 'asc' }],
        include: { options: { orderBy: [{ position: 'asc' }, { value: 'asc' }] } },
      }),
    ]);
    return new Taxonomy(
      categories.map((c) => ({
        id: c.id,
        parentId: c.parentId,
        slug: c.slug,
        path: c.path,
        name: c.name,
        description: c.description,
        image: c.image,
        position: c.position,
        isActive: c.isActive,
        isFeatured: c.isFeatured,
        isPetType: c.isPetType,
        seoTitle: c.seoTitle,
        seoDescription: c.seoDescription,
        attributes: c.attributes.map((ca) => ({
          attributeId: ca.attributeId,
          isFilterable: ca.isFilterable,
          isVariantAxis: ca.isVariantAxis,
          position: ca.position,
        })),
      })),
      attributes.map((a): Attribute => ({
        id: a.id,
        code: a.code,
        name: a.name,
        type: a.type,
        ...optional('unit', a.unit),
        options: a.options.map((o) => ({
          id: o.id,
          value: o.value,
          label: o.label,
          ...optional('colorHex', o.colorHex),
          position: o.position,
        })),
      })),
    );
  }
}
