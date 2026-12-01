import mongoose from 'mongoose';
import { Order, IOrder, IOrderItem } from '../models/Order';
import { Product, IProduct } from '../models/Product';
import { CreateOrderInput, UpdateOrderDetailsInput } from '../schemas/order.schema';
import { resolveLineItemPrice, calculateShippingFee } from './pricing.service';
import { validateAndApplyCoupon } from './coupon.service';
import { AppError } from '../utils/AppError';
import { invalidateStatsCache } from './stats.service';

/**
 * Creates a new order. Eliminates N+1 queries by batch-fetching products.
 * Atomically updates stock levels using bulkWrite.
 */
export async function createOrder(
  userId: string | undefined,
  input: CreateOrderInput
): Promise<IOrder> {
  // 1. Batch fetch all products in a single database query
  const productIds = [...new Set(input.orderItems.map((item) => item.productId))];

  const products = await Product.find({ _id: { $in: productIds } });
  const productMap = new Map<string, IProduct>();
  products.forEach((p) => productMap.set(p._id.toString(), p));

  // 2. Validate all products and stock availability
  let calculatedItemsPrice = 0;
  const verifiedItems: IOrderItem[] = [];
  const stockBulkOperations: any[] = [];

  for (const item of input.orderItems) {
    const product = productMap.get(item.productId);
    if (!product) {
      throw AppError.notFound(`Product with ID "${item.productId}" not found`);
    }

    // Find variant for stock check
    const variant = product.variants.find((v) => v.sku === item.variantSku);
    if (variant && variant.stock < item.quantity) {
      throw AppError.badRequest(
        `Insufficient stock for "${product.name}" (${variant.size}). Available: ${variant.stock}, Requested: ${item.quantity}`,
        'INSUFFICIENT_STOCK'
      );
    }

    const unitPrice = resolveLineItemPrice(product, item);
    calculatedItemsPrice += unitPrice * item.quantity;

    verifiedItems.push({
      productId: product._id as mongoose.Types.ObjectId,
      variantSku: item.variantSku,
      name: product.name,
      price: unitPrice,
      quantity: item.quantity,
      size: item.size || variant?.size,
      color: item.color || variant?.color,
      image: item.image || product.images[0],
    });

    // Prepare atomic stock decrement with non-negative guard
    if (variant) {
      stockBulkOperations.push({
        updateOne: {
          filter: {
            _id: product._id,
            'variants.sku': variant.sku,
            'variants.stock': { $gte: item.quantity },
          },
          update: { $inc: { 'variants.$.stock': -item.quantity } },
        },
      });
    } else if (product.variants && product.variants.length > 0) {
      throw AppError.badRequest(
        `Selected size/variant "${item.variantSku}" for "${product.name}" was not found`,
        'INVALID_VARIANT'
      );
    }
  }

  // 3. Coupon and discount verification
  let calculatedDiscount = 0;
  let appliedCouponCode: string | undefined;

  if (input.couponCode) {
    const couponResult = await validateAndApplyCoupon(input.couponCode, calculatedItemsPrice);
    calculatedDiscount = couponResult.discountAmount;
    appliedCouponCode = couponResult.coupon.code;
  }

  // 4. Server-enforced shipping price
  const shippingPrice = calculateShippingFee(input.shippingAddress.city);
  const taxPrice = 0;
  const totalAmount = Math.max(0, calculatedItemsPrice + shippingPrice + taxPrice - calculatedDiscount);

  // 5. Decrement inventory atomically via bulkWrite with overselling protection
  let stockDecremented = false;
  if (stockBulkOperations.length > 0) {
    const bulkWriteResult = await Product.bulkWrite(stockBulkOperations);
    if (bulkWriteResult.modifiedCount !== stockBulkOperations.length) {
      // Revert any partially decremented items if one item was insufficient
      try {
        const revertOps = stockBulkOperations.map((op: any) => ({
          updateOne: {
            filter: { _id: op.updateOne.filter._id, 'variants.sku': op.updateOne.filter['variants.sku'] },
            update: { $inc: { 'variants.$.stock': Math.abs(op.updateOne.update.$inc['variants.$.stock']) } },
          },
        }));
        await Product.bulkWrite(revertOps);
      } catch (revertErr) {
        console.error('[createOrder] Revert error on stock conflict:', revertErr);
      }

      throw AppError.badRequest(
        'One or more selected items were just purchased by another customer and are now out of stock. Please refresh your cart.',
        'INSUFFICIENT_STOCK'
      );
    }
    stockDecremented = true;
  }

  // 6. Create order with automated stock rollback guarantee if saving fails
  try {
    const order = new Order({
      ...(userId ? { userId: new mongoose.Types.ObjectId(userId) } : {}),
      ...(input.guestEmail ? { guestEmail: input.guestEmail.toLowerCase() } : {}),
      items: verifiedItems,
      shippingAddress: input.shippingAddress,
      itemsPrice: calculatedItemsPrice,
      shippingPrice,
      taxPrice,
      discountAmount: calculatedDiscount,
      totalAmount,
      paymentMethod: input.paymentMethod,
      couponCode: appliedCouponCode,
      bkashNumber: input.bkashNumber,
      bkashTxnId: input.bkashTxnId,
      status: 'PENDING',
    });

    const savedOrder = await order.save();
    invalidateStatsCache();

    return savedOrder;
  } catch (saveError) {
    // If order creation fails after inventory deduction, restore inventory immediately
    if (stockDecremented && stockBulkOperations.length > 0) {
      try {
        const rollbackOps = stockBulkOperations.map((op: any) => ({
          updateOne: {
            filter: { _id: op.updateOne.filter._id, 'variants.sku': op.updateOne.filter['variants.sku'] },
            update: { $inc: { 'variants.$.stock': Math.abs(op.updateOne.update.$inc['variants.$.stock']) } },
          },
        }));
        await Product.bulkWrite(rollbackOps);
        console.warn(`[createOrder] Successfully restored inventory after order save failure.`);
      } catch (rollbackErr) {
        console.error('[createOrder] CRITICAL: Failed to rollback stock after order save failure:', rollbackErr);
      }
    }
    throw saveError;
  }
}

/**
 * Restores product stock when an order is cancelled or returned.
 */
export async function restoreOrderStock(order: IOrder): Promise<void> {
  const stockBulkOperations = order.items.map((item) => ({
    updateOne: {
      filter: { _id: item.productId, 'variants.sku': item.variantSku },
      update: { $inc: { 'variants.$.stock': item.quantity } },
    },
  }));

  if (stockBulkOperations.length > 0) {
    await Product.bulkWrite(stockBulkOperations);
  }
}

/**
 * Updates order status and handles stock adjustment on cancellation.
 */
export async function updateOrderStatus(
  orderId: string,
  newStatus: IOrder['status'],
  operator?: { userId?: string; email?: string; name?: string }
): Promise<IOrder> {
  const order = await Order.findById(orderId);
  if (!order) {
    throw AppError.notFound('Order not found');
  }

  const previousStatus = order.status;
  order.status = newStatus;

  if (newStatus === 'DELIVERED') {
    order.isDelivered = true;
    order.deliveredAt = new Date();
  }

  // Record into order's own chronological status history
  if (!order.statusHistory) {
    order.statusHistory = [];
  }
  order.statusHistory.push({
    status: newStatus,
    changedBy: operator?.email || 'admin@jeansloop.com',
    changedByName: operator?.name || 'Staff / Admin',
    changedAt: new Date(),
  });

  // If cancelling or returning from an active state, restore inventory
  if ((newStatus === 'CANCELLED' || newStatus === 'RETURNED') && previousStatus !== 'CANCELLED' && previousStatus !== 'RETURNED') {
    await restoreOrderStock(order);
  }

  const updated = await order.save();
  invalidateStatsCache();
  return updated;
}

/**
 * Updates order details (address, exchange, bKash txn) safely.
 */
export async function updateOrderDetails(orderId: string, data: UpdateOrderDetailsInput): Promise<IOrder> {
  const order = await Order.findById(orderId);
  if (!order) {
    throw AppError.notFound('Order not found');
  }

  if (data.shippingAddress) {
    order.shippingAddress = {
      ...order.shippingAddress,
      ...data.shippingAddress,
    };
  }

  if (data.exchangeAmount !== undefined) {
    order.exchangeAmount = data.exchangeAmount;
  }
  if (data.bkashNumber !== undefined) {
    order.bkashNumber = data.bkashNumber;
  }
  if (data.bkashTxnId !== undefined) {
    order.bkashTxnId = data.bkashTxnId;
  }

  const updated = await order.save();
  return updated;
}

function normalizeBdPhone(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (digits.startsWith('880') && digits.length === 13) {
    return digits.slice(2);
  }
  return digits;
}

/**
 * Public order tracking lookup verified by both Order ID (full 24-char ObjectId or 6-char suffix) and Phone number.
 */
export async function trackGuestOrder(rawOrderId: string, rawPhone: string) {
  const cleanId = rawOrderId.trim().replace(/^#/, '').toLowerCase();
  const normalizedPhone = normalizeBdPhone(rawPhone);

  if (normalizedPhone.length < 6) {
    throw AppError.badRequest('Please enter a valid phone number', 'INVALID_PHONE');
  }

  let matchedOrder: IOrder | null = null;

  if (mongoose.Types.ObjectId.isValid(cleanId) && cleanId.length === 24) {
    const candidate = await Order.findById(cleanId);
    if (candidate) {
      const phoneMatches =
        normalizeBdPhone(candidate.shippingAddress.phone) === normalizedPhone ||
        (candidate.shippingAddress.altPhone
          ? normalizeBdPhone(candidate.shippingAddress.altPhone) === normalizedPhone
          : false);
      if (phoneMatches) {
        matchedOrder = candidate;
      }
    }
  } else if (/^[a-f0-9]{6,24}$/i.test(cleanId)) {
    const tailDigits = normalizedPhone.slice(-8);
    const tailRegex = new RegExp(tailDigits.split('').join('\\D*'));
    const candidates = await Order.find({
      $or: [
        { 'shippingAddress.phone': { $regex: tailRegex } },
        { 'shippingAddress.altPhone': { $regex: tailRegex } },
      ],
    })
      .sort({ createdAt: -1 })
      .limit(50);

    matchedOrder =
      candidates.find((c) => {
        const phoneMatches =
          normalizeBdPhone(c.shippingAddress.phone) === normalizedPhone ||
          (c.shippingAddress.altPhone
            ? normalizeBdPhone(c.shippingAddress.altPhone) === normalizedPhone
            : false);
        return phoneMatches && c._id.toString().toLowerCase().endsWith(cleanId);
      }) || null;
  }

  if (!matchedOrder) {
    throw AppError.notFound('No matching order found for this Order ID and phone number');
  }

  return {
    _id: matchedOrder._id,
    status: matchedOrder.status,
    statusHistory: (matchedOrder.statusHistory || []).map((h) => ({
      status: h.status,
      changedAt: h.changedAt,
      note: h.note,
    })),
    items: matchedOrder.items,
    shippingAddress: {
      fullName: matchedOrder.shippingAddress.fullName,
      city: matchedOrder.shippingAddress.city,
      street: matchedOrder.shippingAddress.street,
      country: matchedOrder.shippingAddress.country,
    },
    itemsPrice: matchedOrder.itemsPrice,
    shippingPrice: matchedOrder.shippingPrice,
    discountAmount: matchedOrder.discountAmount,
    totalAmount: matchedOrder.totalAmount,
    paymentMethod: matchedOrder.paymentMethod,
    isPaid: matchedOrder.isPaid,
    isDelivered: matchedOrder.isDelivered,
    deliveredAt: matchedOrder.deliveredAt,
    trackingNumber: matchedOrder.trackingNumber,
    createdAt: matchedOrder.createdAt,
    updatedAt: matchedOrder.updatedAt,
  };
}
