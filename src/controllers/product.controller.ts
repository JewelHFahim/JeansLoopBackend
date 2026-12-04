import { Request, Response } from 'express';
import { Product } from '../models/Product';
import { asyncHandler } from '../utils/asyncHandler';
import { sendSuccess, sendPaginated } from '../utils/apiResponse';
import { AppError } from '../utils/AppError';
import { recordActivity } from '../services/activity.service';
import { escapeRegex } from '../utils/escapeRegex';
import { ProductQueryInput } from '../schemas/product.schema';
import { deleteLocalImage } from '../services/image.service';
import { cache } from '../services/cache.service';

export const getProducts = asyncHandler(async (req: Request, res: Response) => {
  const queryInput = req.query as unknown as ProductQueryInput;
  const page = Number(queryInput.page) || 1;
  const limit = Number(queryInput.limit) || 20;
  const skip = (page - 1) * limit;

  const conditions: any[] = [];

  // Status / Draft filter
  if (queryInput.status === 'published') {
    conditions.push({ isDraft: false });
  } else if (queryInput.status === 'draft') {
    conditions.push({ isDraft: true });
  } else if (!queryInput.includeDrafts && queryInput.status !== 'all') {
    // Default public storefront behavior: only published
    conditions.push({ isDraft: false });
  }

  // 1. Keyword search (utilizes MongoDB Text index when viable, with regex token matching fallback)
  const rawKeyword = (
    queryInput.keyword ||
    (queryInput as any).search ||
    (queryInput as any).q ||
    (queryInput as any).name
  )?.trim();

  let useTextScoreSort = false;

  if (rawKeyword) {
    const escaped = escapeRegex(rawKeyword);
    const tokens = rawKeyword.split(/\s+/).filter(Boolean).map(escapeRegex);

    // If query has alphanumeric tokens without regex operators, prefer MongoDB full-text index
    if (/^[a-zA-Z0-9\s_-]+$/.test(rawKeyword) && !queryInput.sort) {
      conditions.push({ $text: { $search: rawKeyword } });
      useTextScoreSort = true;
    } else {
      const keywordClauses: any[] = [
        { name: { $regex: escaped, $options: 'i' } },
        { 'variants.sku': { $regex: escaped, $options: 'i' } },
        { category: { $regex: escaped, $options: 'i' } },
        { color: { $regex: escaped, $options: 'i' } },
        { description: { $regex: escaped, $options: 'i' } },
      ];

      // If multi-word search (e.g. "Sea Black"), match if all words match across key fields
      if (tokens.length > 1) {
        keywordClauses.push({
          $and: tokens.map((token: string) => ({
            $or: [
              { name: { $regex: token, $options: 'i' } },
              { 'variants.sku': { $regex: token, $options: 'i' } },
              { category: { $regex: token, $options: 'i' } },
              { color: { $regex: token, $options: 'i' } },
            ],
          })),
        });
      }

      conditions.push({ $or: keywordClauses });
    }
  }

  // 2. Category filter
  if (queryInput.category && queryInput.category !== 'all') {
    const cat = queryInput.category.toLowerCase();
    if (cat === 'formal' || cat === 'trouser') {
      conditions.push({ category: { $regex: '^(formal|trouser)$', $options: 'i' } });
    } else {
      const escapedCat = escapeRegex(queryInput.category);
      conditions.push({ category: { $regex: `^${escapedCat}$`, $options: 'i' } });
    }
  }

  // 3. Discount filter (doesn't overwrite keyword $or)
  if (queryInput.hasDiscount) {
    conditions.push({
      $or: [
        { discountPercentage: { $gt: 0 } },
        { discountAmount: { $gt: 0 } },
        {
          $and: [
            { discountedPrice: { $gt: 0 } },
            { $expr: { $lt: ['$discountedPrice', '$price'] } },
          ],
        },
      ],
    });
  }

  // 4. Price range filter
  if (queryInput.minPrice !== undefined || queryInput.maxPrice !== undefined) {
    const priceFilter: Record<string, number> = {};
    if (queryInput.minPrice !== undefined) priceFilter.$gte = Number(queryInput.minPrice);
    if (queryInput.maxPrice !== undefined) priceFilter.$lte = Number(queryInput.maxPrice);
    conditions.push({ price: priceFilter });
  }

  // 5. Size filter on variants array (supports single, comma-separated, case-insensitive)
  if (queryInput.size) {
    const rawSizes = queryInput.size
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (rawSizes.length === 1) {
      conditions.push({ 'variants.size': { $regex: `^${escapeRegex(rawSizes[0])}$`, $options: 'i' } });
    } else if (rawSizes.length > 1) {
      conditions.push({
        'variants.size': {
          $in: rawSizes.map((s) => new RegExp(`^${escapeRegex(s)}$`, 'i')),
        },
      });
    }
  }

  // 6. Stock status filter
  if (queryInput.stockStatus === 'inStock') {
    conditions.push({ 'variants.stock': { $gt: 0 } });
  } else if (queryInput.stockStatus === 'outOfStock') {
    conditions.push({ 'variants.stock': { $not: { $gt: 0 } } });
  } else if (queryInput.stockStatus === 'lowStock') {
    conditions.push({ 'variants.stock': { $gt: 0, $lte: 5 } });
  }

  const mongoQuery = conditions.length > 1 ? { $and: conditions } : conditions.length === 1 ? conditions[0] : {};

  // Sorting
  let sortOption: Record<string, 1 | -1 | { $meta: 'textScore' }> = { createdAt: -1 };
  if (useTextScoreSort) {
    sortOption = { score: { $meta: 'textScore' } as any };
  } else if (queryInput.sort === 'price-low') {
    sortOption = { price: 1 };
  } else if (queryInput.sort === 'price-high') {
    sortOption = { price: -1 };
  } else if (queryInput.sort === 'name' || queryInput.sort === 'name-asc') {
    sortOption = { name: 1 };
  } else if (queryInput.sort === 'name-desc') {
    sortOption = { name: -1 };
  } else if (queryInput.sort === 'oldest') {
    sortOption = { createdAt: 1 };
  }

  const isNameSort = queryInput.sort === 'name' || queryInput.sort === 'name-asc' || queryInput.sort === 'name-desc';

  const findQuery = Product.find(mongoQuery).sort(sortOption as any);
  if (useTextScoreSort) {
    findQuery.select({ score: { $meta: 'textScore' } });
  }
  if (isNameSort) {
    findQuery.collation({ locale: 'en', strength: 2 });
  }

  const [products, total] = await Promise.all([
    findQuery.skip(skip).limit(limit),
    Product.countDocuments(mongoQuery),
  ]);

  sendPaginated(res, products, {
    page,
    limit,
    total,
    pages: Math.ceil(total / limit) || 1,
  });
});

export const getProductBySlug = asyncHandler(async (req: Request, res: Response) => {
  const slug = String(req.params.slug).toLowerCase();
  const cacheKey = `product:slug:${slug}`;
  const cached = await cache.get(cacheKey);
  if (cached) {
    return sendSuccess(res, cached);
  }

  const product = await Product.findOne({ slug });
  if (!product) {
    throw AppError.notFound(`Product with slug "${slug}" not found`);
  }
  await cache.set(cacheKey, product, 300); // 5 min TTL
  sendSuccess(res, product);
});

export const getProductById = asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  const product = await Product.findById(id);
  if (!product) {
    throw AppError.notFound(`Product with ID "${id}" not found`);
  }
  sendSuccess(res, product);
});

export const createProduct = asyncHandler(async (req: Request, res: Response) => {
  // Check slug uniqueness
  const existing = await Product.findOne({ slug: req.body.slug });
  if (existing) {
    throw AppError.conflict('A product with this slug already exists');
  }

  const productData = {
    ...req.body,
    createdBy: {
      userId: req.user!.userId,
      email: req.user!.email,
    },
  };

  const product = await Product.create(productData);

  recordActivity({
    userId: req.user!.userId,
    userEmail: req.user!.email,
    userRole: req.user!.role,
    action: 'PRODUCT_CREATED',
    entityType: 'PRODUCT',
    entityId: product._id.toString(),
    entityTitle: product.name,
    description: `Created new product "${product.name}"`,
  });

  sendSuccess(res, product, 'Product created successfully', 201);
  await cache.invalidatePrefix('product:');
});

export const updateProduct = asyncHandler(async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const product = await Product.findById(id);
  if (!product) {
    throw AppError.notFound('Product not found');
  }

  if (req.body.slug && req.body.slug !== product.slug) {
    const existing = await Product.findOne({ slug: req.body.slug });
    if (existing) {
      throw AppError.conflict('A product with this slug already exists');
    }
  }

  Object.assign(product, req.body);
  product.updatedBy = {
    userId: req.user!.userId as any,
    email: req.user!.email,
  };
  const updated = await product.save();

  recordActivity({
    userId: req.user!.userId,
    userEmail: req.user!.email,
    userRole: req.user!.role,
    action: 'PRODUCT_UPDATED',
    entityType: 'PRODUCT',
    entityId: updated._id.toString(),
    entityTitle: updated.name,
    description: `Updated product details/pricing for "${updated.name}"`,
  });

  await cache.invalidatePrefix('product:');
  sendSuccess(res, updated, 'Product updated successfully');
});

export const deleteProduct = asyncHandler(async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const product = await Product.findByIdAndDelete(id);
  if (!product) {
    throw AppError.notFound('Product not found');
  }

  // File cleanup: delete product images from local storage if not referenced by any other product
  if (Array.isArray(product.images) && product.images.length > 0) {
    for (const imgUrl of product.images) {
      try {
        const stillInUse = await Product.exists({ images: imgUrl });
        if (!stillInUse) {
          await deleteLocalImage(imgUrl);
        }
      } catch (err) {
        console.warn(`[deleteProduct] Image cleanup error for "${imgUrl}":`, err);
      }
    }
  }

  recordActivity({
    userId: req.user!.userId,
    userEmail: req.user!.email,
    userRole: req.user!.role,
    action: 'PRODUCT_DELETED',
    entityType: 'PRODUCT',
    entityId: id,
    entityTitle: product.name,
    description: `Deleted product "${product.name}" permanently`,
  });

  await cache.invalidatePrefix('product:');
  sendSuccess(res, null, 'Product deleted successfully');
});

export const getProductSizes = asyncHandler(async (req: Request, res: Response) => {
  const category = req.query.category as string | undefined;
  const cacheKey = `product:sizes:${category || 'all'}`;
  const cached = await cache.get(cacheKey);
  if (cached) {
    return sendSuccess(res, cached, 'Product sizes retrieved successfully (cached)');
  }

  const filter: any = { isDraft: false };

  if (category && category !== 'all') {
    const cat = category.toLowerCase();
    if (cat === 'formal' || cat === 'trouser') {
      filter.category = { $regex: '^(formal|trouser)$', $options: 'i' };
    } else {
      filter.category = { $regex: `^${escapeRegex(category)}$`, $options: 'i' };
    }
  }

  const sizes = await Product.distinct('variants.size', filter);

  // Filter out blanks and sort: numeric waist sizes ascending, then letter sizes
  const validSizes = sizes.filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
  const sizeOrder: Record<string, number> = {
    xs: 1,
    s: 2,
    m: 3,
    l: 4,
    xl: 5,
    '2xl': 6,
    xxl: 6,
    '3xl': 7,
    xxxl: 7,
  };

  validSizes.sort((a, b) => {
    const numA = parseFloat(a);
    const numB = parseFloat(b);
    if (!isNaN(numA) && !isNaN(numB)) return numA - numB;
    if (!isNaN(numA)) return -1;
    if (!isNaN(numB)) return 1;

    const rankA = sizeOrder[a.toLowerCase()] ?? 99;
    const rankB = sizeOrder[b.toLowerCase()] ?? 99;
    if (rankA !== rankB) return rankA - rankB;

    return a.localeCompare(b);
  });

  await cache.set(cacheKey, validSizes, 300); // 5 min TTL
  sendSuccess(res, validSizes, 'Product sizes retrieved successfully');
});
