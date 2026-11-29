// The app's database functions (supabase.rpc(...)), ported from the PL/pgSQL in supabase/migrations,
// plus the order notifications trigger (handle_order_notifications).
import {Ctx, getRow, insertRow, isDelivery, setAfterWriteHook, systemCtx, updateRow} from './db';
import {ACTIVE_STATUSES, HttpError, ORDER_STATUSES, cleanText, now} from './util';

const isAdmin = (ctx: Ctx) => ctx.role === 'admin';
const round2 = (n: number) => Math.round(n * 100) / 100;
const fail = (message: string, status = 400) => { throw new HttpError(status, message, 'P0001'); };

async function requireOrder(ctx: Ctx, id: string) {
  const order = await getRow(ctx, 'orders', String(id || ''));
  if (!order) fail('Order not found.', 404);
  return order;
}

async function adjustCourierCount(ctx: Ctx, courierId: string | null, delta: number) {
  if (!courierId) return;
  await ctx.env.DB.prepare('UPDATE couriers SET active_orders_count = MAX(0, active_orders_count + ?), updated_at = ? WHERE id = ?').bind(delta, now(), courierId).run();
}

const RPCS: Record<string, (ctx: Ctx, p: any) => Promise<any>> = {
  async rpc_ensure_user_profile(ctx) {
    if (!ctx.uid) fail('Not authenticated', 401);
    const profile = await getRow(ctx, 'profiles', ctx.uid!);
    if (profile) return profile;
    const user: any = await ctx.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(ctx.uid).first();
    if (!user) fail('Auth user not found', 404);
    const meta = JSON.parse(user.user_metadata || '{}');
    return insertRow(systemCtx(ctx), 'profiles', {
      id: ctx.uid, email: user.email, full_name: meta.full_name || meta.name || (user.email ? user.email.split('@')[0] : 'Client'),
      phone: meta.phone || user.phone, role: 'client',
    });
  },

  async rpc_create_order(ctx, p) {
    if (!ctx.uid) fail('Authentication required: You must be logged in to create an order.', 401);
    let userId = ctx.uid!;
    if (p.p_user_id && p.p_user_id !== ctx.uid) {
      if (!isAdmin(ctx)) fail('Unauthorized: You cannot place an order for another user.', 403);
      userId = p.p_user_id;
    }
    // Rate limit: at most 5 orders in 5 minutes per user
    const since = new Date(Date.now() - 300000).toISOString();
    const recent: any = await ctx.env.DB.prepare('SELECT COUNT(*) AS n FROM orders WHERE user_id = ? AND created_at > ?').bind(userId, since).first();
    if (recent.n >= 5) fail('Trop de commandes en peu de temps. Veuillez patienter avant de passer une nouvelle commande.', 429);

    const profile = await getRow(ctx, 'profiles', userId);
    if (!profile) fail(`User profile not found for ID ${userId}.`);

    const address = cleanText(p.p_delivery_address_text, 300);
    if (!address) fail('Delivery address is required.');
    const items = Array.isArray(p.p_items) ? p.p_items : [];
    if (!items.length) fail('Order must contain at least one item.');

    let subtotal = 0;
    const validated = [];
    for (const item of items) {
      const type = item.item_type || 'product';
      const quantity = Math.max(1, Math.min(parseInt(item.quantity, 10) || 1, 100));
      const custom = Array.isArray(item.selected_customizations) ? item.selected_customizations.reduce((s: number, c: any) => s + (Number(c?.price) || 0), 0) : 0;
      let unit = 0, name = '', productId = null, menuItemId = null;
      if (type === 'restaurant_menu_item') {
        const menu = item.menu_item_id ? await getRow(ctx, 'restaurant_menu_items', String(item.menu_item_id)) : null;
        menuItemId = menu ? menu.id : null;
        unit = (menu ? Number(menu.price) : Number(item.unit_price) || 0) + custom;
        name = menu ? menu.name : cleanText(item.product_name || 'Menu Item', 150)!;
      } else {
        const product = item.product_id ? await getRow(ctx, 'products', String(item.product_id)) : null;
        productId = product ? product.id : null;
        unit = (product ? Number(product.price) : Number(item.unit_price) || 0) + custom;
        name = product ? product.name : cleanText(item.product_name || 'Produit', 150)!;
      }
      const total = round2(unit * quantity);
      subtotal += total;
      validated.push({
        item_type: type, product_id: productId, menu_item_id: menuItemId, raw_item_id: item.raw_item_id ?? null, product_name: name,
        quantity, unit_price: round2(unit), total_price: total, selected_customizations: item.selected_customizations ?? null,
        selected_customizations_text: cleanText(item.selected_customizations_text, 200), special_instructions: cleanText(item.special_instructions, 300),
      });
    }
    subtotal = round2(subtotal);

    // Delivery fee and promotions, same rules as the SQL function
    let deliveryFee = 15, discount = 0;
    if (p.p_delivery_mode === 'PICKUP' || subtotal >= 300) deliveryFee = 0;
    else {
      const past: any = await ctx.env.DB.prepare("SELECT COUNT(*) AS n FROM orders WHERE user_id = ? AND status = 'DELIVERED'").bind(userId).first();
      if (past.n > 0 && past.n % 4 === 3) deliveryFee = 0;
    }
    const promoCode = (cleanText(p.p_promo_code, 30) || '').toUpperCase();
    if (promoCode) {
      const promo: any = await ctx.env.DB.prepare('SELECT * FROM promo_codes WHERE code = ? AND is_active = 1').bind(promoCode).first();
      if (promo) {
        if (promo.discount_type === 'PERCENTAGE' || promo.discount_type === 'PERCENT') discount = round2(subtotal * promo.discount_value / 100);
        else if (promo.discount_type === 'FIXED') discount = Math.min(promo.discount_value, subtotal);
        else if (promo.discount_type === 'FREE_DELIVERY') deliveryFee = 0;
      }
    }
    const total = Math.max(0, round2(subtotal + deliveryFee - discount));
    const day = new Date().toISOString().slice(2, 10).replace(/-/g, '');
    const sys = systemCtx(ctx);
    const order = await insertRow(sys, 'orders', {
      user_id: userId, order_number: `QK-${day}-${String(Math.floor(Math.random() * 10000)).padStart(4, '0')}`, status: 'PENDING',
      subtotal, delivery_fee: deliveryFee, discount_amount: discount, total, delivery_address_text: address, address_id: p.p_address_id || null,
      delivery_mode: p.p_delivery_mode || 'DELIVERY', payment_method: p.p_payment_method || 'CASH', payment_status: 'PENDING',
      notes: cleanText(p.p_notes, 500), prescription_storage_path: p.p_prescription_storage_path || null,
      is_package_delivery: !!p.p_is_package_delivery, package_details: p.p_package_details ?? null, promo_code: promoCode || null,
      customer_name: cleanText(p.p_customer_name, 100) || profile.full_name, customer_phone: cleanText(p.p_customer_phone, 30) || profile.phone,
    });
    for (const item of validated) await insertRow(sys, 'order_items', {...item, order_id: order.id});
    return order;
  },

  async rpc_update_order_status(ctx, p) {
    const order = await requireOrder(ctx, p.p_order_id);
    if (!ORDER_STATUSES.includes(p.p_new_status)) fail(`invalid input value for enum order_status: "${p.p_new_status}"`);
    if (['DELIVERED', 'CANCELLED'].includes(order.status)) fail(`Cannot change status of an order that is already ${order.status}.`);
    if (!isAdmin(ctx) && !(isDelivery(ctx) && order.courier_id && order.courier_id === ctx.courierId)) fail('Unauthorized: You are not assigned to this order.', 403);
    const saved = await updateRow(systemCtx(ctx), 'orders', order, {
      status: p.p_new_status, estimated_delivery_minutes: p.p_new_status === 'DELIVERED' ? 0 : order.estimated_delivery_minutes,
    });
    if (p.p_new_status === 'DELIVERED') await adjustCourierCount(ctx, saved.courier_id, -1);
    return saved;
  },

  async rpc_claim_order(ctx, p) {
    if (!isDelivery(ctx) && !isAdmin(ctx)) fail('Unauthorized: Only active delivery couriers or administrators can claim orders.', 403);
    const courierId = ctx.courierId;
    if (!courierId && !isAdmin(ctx)) fail('Courier account record not found.');
    if (!isAdmin(ctx) && courierId) {
      const c: any = await ctx.env.DB.prepare('SELECT active_orders_count FROM couriers WHERE id = ?').bind(courierId).first();
      if (c && c.active_orders_count >= 3) fail(`Limite atteinte: Vous avez déjà ${c.active_orders_count} commandes actives en cours. Terminez une livraison avant d en réclamer une autre.`);
    }
    const order = await requireOrder(ctx, p.p_order_id);
    if (order.courier_id && order.courier_id !== courierId) fail('Cette commande a déjà été prise en charge par un autre livreur.');
    if (!ACTIVE_STATUSES.includes(order.status)) fail(`La commande ne peut pas être réclamée avec son statut actuel (${order.status}).`);
    const courier = courierId ? await getRow(ctx, 'couriers', courierId) : null;
    const saved = await updateRow(systemCtx(ctx), 'orders', order, {
      courier_id: courierId || order.courier_id, driver_name: courier?.name ?? order.driver_name, driver_phone: courier?.phone ?? order.driver_phone, status: 'OUT_FOR_DELIVERY',
    });
    await adjustCourierCount(ctx, courierId, 1);
    return saved;
  },

  async rpc_cancel_order(ctx, p) {
    const order = await requireOrder(ctx, p.p_order_id);
    if (order.user_id !== ctx.uid && !isAdmin(ctx)) fail('Unauthorized: You do not own this order.', 403);
    if (!isAdmin(ctx) && ['OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED'].includes(order.status)) fail(`Cannot cancel an order that is already ${order.status}.`);
    const reason = cleanText(p.p_reason, 200);
    const saved = await updateRow(systemCtx(ctx), 'orders', order, {
      status: 'CANCELLED', notes: reason ? `${order.notes ? order.notes + ' | ' : ''}[Annulée: ${reason}]` : order.notes,
    });
    await adjustCourierCount(ctx, saved.courier_id, -1);
    return saved;
  },

  async rpc_assign_courier(ctx, p) {
    if (!isAdmin(ctx)) fail('Unauthorized: Only administrators can dispatch and assign couriers to orders.', 403);
    const order = await requireOrder(ctx, p.p_order_id);
    if (['DELIVERED', 'CANCELLED'].includes(order.status)) fail(`Cannot assign courier to an order that is already ${order.status}.`);
    const courier = await getRow(ctx, 'couriers', String(p.p_courier_id || ''));
    if (!courier) fail(`Courier not found for ID ${p.p_courier_id}.`, 404);
    const saved = await updateRow(systemCtx(ctx), 'orders', order, {
      courier_id: courier.id, driver_name: courier.name, driver_phone: courier.phone,
      status: ACTIVE_STATUSES.includes(order.status) ? 'OUT_FOR_DELIVERY' : order.status,
    });
    if (order.courier_id !== courier.id) { await adjustCourierCount(ctx, order.courier_id, -1); await adjustCourierCount(ctx, courier.id, 1); }
    return saved;
  },

  async rpc_toggle_courier_availability(ctx, p) {
    const courier = await getRow(ctx, 'couriers', String(p.p_courier_id || ''));
    if (!courier) fail(`Courier not found for ID ${p.p_courier_id}.`, 404);
    if (courier.user_id !== ctx.uid && !isAdmin(ctx)) fail('Unauthorized: You can only modify your own courier availability.', 403);
    return updateRow(systemCtx(ctx), 'couriers', courier, {is_available: !!p.p_is_available});
  },

  async rpc_update_courier_location(ctx, p) {
    const lat = Number(p.p_courier_lat), lng = Number(p.p_courier_lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) fail('Invalid GPS coordinates format.');
    if (lat < 20 || lat > 37 || lng < -18 || lng > 0) fail('Coordonnées GPS hors du territoire opérationnel (Maroc).');
    const order = await requireOrder(ctx, p.p_order_id);
    if (!isAdmin(ctx) && !(isDelivery(ctx) && order.courier_id === ctx.courierId)) fail('Unauthorized: You are not assigned to stream location for this order.', 403);
    if (order.status !== 'OUT_FOR_DELIVERY') return order;
    return updateRow(systemCtx(ctx), 'orders', order, {courier_lat: lat, courier_lng: lng});
  },

  async rpc_update_menu_item(ctx, p) {
    if (!isAdmin(ctx)) fail('Unauthorized: Only administrators can modify menu items.', 403);
    const item = await getRow(ctx, 'restaurant_menu_items', String(p.p_id || ''));
    if (!item) return null;
    return updateRow(systemCtx(ctx), 'restaurant_menu_items', item, pick(p, {p_name: 'name', p_price: 'price', p_description: 'description', p_category: 'category', p_image_url: 'image_url', p_is_popular: 'is_popular', p_is_available: 'is_available'}));
  },

  async rpc_update_product(ctx, p) {
    if (!isAdmin(ctx)) fail('Unauthorized: Only administrators can modify products.', 403);
    const product = await getRow(ctx, 'products', String(p.p_id || ''));
    if (!product) return null;
    return updateRow(systemCtx(ctx), 'products', product, pick(p, {p_name: 'name', p_price: 'price', p_description: 'description', p_stock: 'stock', p_category_id: 'category_id', p_image_url: 'image_url', p_is_available: 'is_available'}));
  },

  async rpc_update_restaurant(ctx, p) {
    if (!isAdmin(ctx)) fail('Unauthorized: Only administrators can modify restaurants.', 403);
    const resto = await getRow(ctx, 'restaurants', String(p.p_id || ''));
    if (!resto) return null;
    return updateRow(systemCtx(ctx), 'restaurants', resto, pick(p, {p_name: 'name', p_cuisine_type: 'cuisine_type', p_cover_image: 'cover_image', p_delivery_time: 'delivery_time', p_delivery_fee: 'delivery_fee', p_promo_badge: 'promo_badge', p_is_active: 'is_active', p_opening_hours: 'opening_hours'}));
  },
};

/** COALESCE(p_x, column): only the parameters that were given (not null) are changed. */
function pick(p: any, map: Record<string, string>) {
  const out: any = {};
  for (const [param, col] of Object.entries(map)) if (p[param] !== undefined && p[param] !== null) out[col] = p[param];
  return out;
}

export async function callRpc(ctx: Ctx, name: string, params: any) {
  const fn = RPCS[name];
  if (!fn) throw new HttpError(404, `Could not find the function public.${name} in the schema cache`, 'PGRST202');
  return fn(ctx, params || {});
}

// ---------- Notifications (same messages as handle_order_notifications) ----------
const STATUS_TEXT: Record<string, string> = {
  PREPARING: 'est en cours de préparation.', READY: 'est prête pour livraison.', DELIVERED: 'a été livrée avec succès.', CANCELLED: 'a été annulée.',
};

async function notify(ctx: Ctx, userId: string, title: string, body: string, type: string, order: any, data: any) {
  await insertRow(systemCtx(ctx), 'notifications', {user_id: userId, title, body, type, order_id: order.id, order_number: order.order_number, data, is_read: false});
}

setAfterWriteHook(async (ctx, table, event, row, old) => {
  if (table !== 'orders' || !row) return;
  const num = row.order_number || '';
  if (event === 'INSERT') {
    const admins = await ctx.env.DB.prepare("SELECT id FROM profiles WHERE lower(role) = 'admin'").all<any>();
    for (const a of admins.results)
      await notify(ctx, a.id, `Nouvelle commande #${num || 'CMD'}`, `Une nouvelle commande de ${row.total ?? 0} DH vient d'arriver.`, 'NEW_ORDER', row,
        {orderId: row.id, orderNumber: num, total: row.total, deliveryMode: row.delivery_mode, paymentMethod: row.payment_method});
    return;
  }
  if (event !== 'UPDATE' || !old) return;
  if (row.courier_id && row.courier_id !== old.courier_id) {
    const courier: any = await ctx.env.DB.prepare('SELECT user_id FROM couriers WHERE id = ?').bind(row.courier_id).first();
    if (courier?.user_id)
      await notify(ctx, courier.user_id, 'Nouvelle livraison assignée', `La commande #${num || 'CMD'} vous a été confiée.`, 'ORDER_ASSIGNED', row,
        {orderId: row.id, orderNumber: num, total: row.total, deliveryAddress: row.delivery_address_text});
  }
  if (row.status !== old.status && row.user_id) {
    const body = row.status === 'OUT_FOR_DELIVERY' ? `Votre livreur est en route avec votre commande #${num} !`
      : `Votre commande #${num} ${STATUS_TEXT[row.status] || 'a été mise à jour.'}`;
    await notify(ctx, row.user_id, 'Statut de votre commande', body, 'ORDER_STATUS_CHANGED', row, {orderId: row.id, orderNumber: num, status: row.status});
  }
});
