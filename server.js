const express = require('express');
const cors = require('cors');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.API_KEY || '';
const DATA_DIR = path.join(__dirname, 'data');

const DEFAULT_ORIGINS = [
    'http://localhost:3000',
    'http://localhost:5173',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:5173'
];

const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

const effectiveOrigins = ALLOWED_ORIGINS.length > 0 ? ALLOWED_ORIGINS : DEFAULT_ORIGINS;

if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

if (!API_KEY) {
    console.warn(
        '[SALSABILAH CORE] WARNING: API_KEY is not set in .env. Protected /api/* endpoints will return 503 until API_KEY is configured.'
    );
}

// ---------- Middleware ----------

const corsOptions = {
    origin: (origin, callback) => {
        // Allow requests with no Origin header (curl, Postman, server-to-server POS clients)
        if (!origin || effectiveOrigins.includes(origin)) {
            return callback(null, true);
        }
        const err = new Error(`CORS policy blocked origin: ${origin}`);
        err.status = 403;
        return callback(err);
    },
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-API-Key'],
    credentials: true
};

app.use(cors(corsOptions));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Safe Async File I/O with Write Serialization ----------

let ioQueue = Promise.resolve();

const withLock = (task) => {
    const result = ioQueue.then(task, task);
    ioQueue = result.catch(() => {});
    return result;
};

const readData = async (filename) => {
    const filePath = path.join(DATA_DIR, filename);
    try {
        const raw = await fsp.readFile(filePath, 'utf8');
        if (!raw.trim()) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) {
            throw new Error(`Expected array in ${filename}`);
        }
        return parsed;
    } catch (err) {
        if (err.code === 'ENOENT') {
            return [];
        }
        // Fail loudly on corrupted JSON instead of silently returning [] and wiping data on next write
        console.error(`[STORAGE ERROR] Failed to read ${filename}:`, err.message);
        const storageErr = new Error(`Corrupted or unreadable data file: ${filename}`);
        storageErr.status = 500;
        throw storageErr;
    }
};

const writeData = async (filename, data) => {
    const filePath = path.join(DATA_DIR, filename);
    const tempPath = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    await fsp.writeFile(tempPath, JSON.stringify(data, null, 2), 'utf8');
    await fsp.rename(tempPath, filePath);
};

// ---------- Helpers & Auth ----------

const asyncHandler = (fn) => (req, res, next) =>
    Promise.resolve(fn(req, res, next)).catch(next);

const makeError = (status, message) => {
    const err = new Error(message);
    err.status = status;
    return err;
};

const isNonEmptyString = (val) => typeof val === 'string' && val.trim().length > 0;

const toFiniteNumber = (val) => {
    const num = Number(val);
    return Number.isFinite(num) ? num : NaN;
};

const isValidDateKey = (str) => typeof str === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(str);

const getDateKey = (isoString) => {
    if (!isoString) return '';
    return new Date(isoString).toISOString().slice(0, 10);
};

const generateId = (prefix) => {
    const short = crypto.randomUUID().split('-')[0].toUpperCase();
    return `${prefix}-${Date.now()}-${short}`;
};

const timingSafeEqualString = (a, b) => {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
};

const authenticateApiKey = (req, res, next) => {
    if (!API_KEY) {
        return res.status(503).json({
            status: 'error',
            message: 'Server authentication is not configured. Set API_KEY in .env.'
        });
    }

    const headerKey = req.header('X-API-Key');
    const authHeader = req.header('Authorization') || '';
    const bearerKey = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const providedKey = (headerKey || bearerKey || '').trim();

    if (!providedKey || !timingSafeEqualString(providedKey, API_KEY)) {
        return res.status(401).json({
            status: 'error',
            message: 'Unauthorized: valid API key required in X-API-Key or Authorization Bearer header.'
        });
    }

    return next();
};

const VALID_PAYMENT_METHODS = ['cash', 'card', 'bkash', 'nagad', 'rocket', 'bank', 'credit', 'other'];
const VALID_SALE_STATUSES = ['completed', 'pending', 'refunded', 'cancelled'];

const validateProductInput = (body, isUpdate = false) => {
    const errors = [];
    const data = {};

    if (!isUpdate || body.name !== undefined) {
        if (!isNonEmptyString(body.name)) {
            errors.push('name must be a non-empty string');
        } else {
            data.name = body.name.trim();
        }
    }

    if (!isUpdate || body.price !== undefined) {
        const price = toFiniteNumber(body.price);
        if (Number.isNaN(price) || price < 0) {
            errors.push('price must be a non-negative number');
        } else {
            data.price = Number(price.toFixed(2));
        }
    }

    if (body.costPrice !== undefined) {
        const costPrice = toFiniteNumber(body.costPrice);
        if (Number.isNaN(costPrice) || costPrice < 0) {
            errors.push('costPrice must be a non-negative number');
        } else {
            data.costPrice = Number(costPrice.toFixed(2));
        }
    } else if (!isUpdate) {
        data.costPrice = 0;
    }

    if (!isUpdate || body.stock !== undefined) {
        const stock = toFiniteNumber(body.stock);
        if (Number.isNaN(stock) || stock < 0 || !Number.isInteger(stock)) {
            errors.push('stock must be a non-negative integer');
        } else {
            data.stock = stock;
        }
    }

    if (body.sku !== undefined) {
        data.sku = typeof body.sku === 'string' ? body.sku.trim() : '';
    } else if (!isUpdate) {
        data.sku = '';
    }

    if (body.category !== undefined) {
        data.category = typeof body.category === 'string' ? body.category.trim() : 'general';
    } else if (!isUpdate) {
        data.category = 'general';
    }

    if (body.unit !== undefined) {
        data.unit = typeof body.unit === 'string' && body.unit.trim() ? body.unit.trim() : 'pcs';
    } else if (!isUpdate) {
        data.unit = 'pcs';
    }

    if (body.description !== undefined) {
        data.description = typeof body.description === 'string' ? body.description.trim() : '';
    } else if (!isUpdate) {
        data.description = '';
    }

    if (errors.length > 0) {
        throw makeError(400, `Validation failed: ${errors.join('; ')}`);
    }

    return data;
};

// ---------- Public Status Routes ----------

app.get('/api/health', (req, res) => {
    res.json({
        status: 'success',
        entity: 'Salsabilah Amin Empires Ltd & S.R. Electronics Park',
        message: 'POS & Automated Ledger Backend Gateway Active',
        authConfigured: Boolean(API_KEY),
        timestamp: new Date().toISOString()
    });
});

app.get('/', (req, res) => {
    res.json({
        status: 'success',
        entity: 'Salsabilah Amin Empires Ltd & S.R. Electronics Park',
        message: 'POS & Automated Ledger Backend Gateway Active',
        health: '/api/health',
        timestamp: new Date().toISOString()
    });
});

// Require API key for all remaining /api/* routes
app.use('/api', authenticateApiKey);

// ---------- Products CRUD ----------

app.get(
    '/api/products',
    asyncHandler(async (req, res) => {
        const products = await readData('products.json');
        const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';
        const category = typeof req.query.category === 'string' ? req.query.category.trim().toLowerCase() : '';

        const filtered = products.filter((item) => {
            if (category && (item.category || '').toLowerCase() !== category) return false;
            if (search) {
                const haystack = `${item.name || ''} ${item.sku || ''} ${item.id || ''}`.toLowerCase();
                if (!haystack.includes(search)) return false;
            }
            return true;
        });

        res.json({ status: 'success', count: filtered.length, products: filtered });
    })
);

app.get(
    '/api/products/:id',
    asyncHandler(async (req, res) => {
        const products = await readData('products.json');
        const product = products.find((p) => p.id === req.params.id);
        if (!product) throw makeError(404, 'Product not found');
        res.json({ status: 'success', product });
    })
);

app.post(
    '/api/products',
    asyncHandler(async (req, res) => {
        const fields = validateProductInput(req.body || {}, false);
        const now = new Date().toISOString();

        const newProduct = await withLock(async () => {
            const products = await readData('products.json');
            const product = {
                ...fields,
                id: generateId('PROD'),
                createdAt: now,
                updatedAt: now
            };
            products.push(product);
            await writeData('products.json', products);
            return product;
        });

        res.status(201).json({
            status: 'success',
            message: 'Product added successfully',
            product: newProduct
        });
    })
);

app.patch(
    '/api/products/:id',
    asyncHandler(async (req, res) => {
        const updates = validateProductInput(req.body || {}, true);
        if (Object.keys(updates).length === 0) {
            throw makeError(400, 'No valid fields provided for update');
        }

        const updatedProduct = await withLock(async () => {
            const products = await readData('products.json');
            const index = products.findIndex((p) => p.id === req.params.id);
            if (index === -1) throw makeError(404, 'Product not found');

            const updated = {
                ...products[index],
                ...updates,
                id: products[index].id,
                createdAt: products[index].createdAt,
                updatedAt: new Date().toISOString()
            };
            products[index] = updated;
            await writeData('products.json', products);
            return updated;
        });

        res.json({
            status: 'success',
            message: 'Product updated successfully',
            product: updatedProduct
        });
    })
);

app.delete(
    '/api/products/:id',
    asyncHandler(async (req, res) => {
        const deleted = await withLock(async () => {
            const products = await readData('products.json');
            const index = products.findIndex((p) => p.id === req.params.id);
            if (index === -1) throw makeError(404, 'Product not found');

            const [removed] = products.splice(index, 1);
            await writeData('products.json', products);
            return removed;
        });

        res.json({
            status: 'success',
            message: 'Product deleted successfully',
            product: deleted
        });
    })
);

// ---------- Sales CRUD (with Automatic Stock Deduction & Restoration) ----------

const adjustStockForItems = (products, items, direction) => {
    // direction: -1 deduct stock, +1 restore stock
    for (const item of items) {
        const product = products.find((p) => p.id === item.productId);
        if (!product) {
            if (direction === -1) {
                throw makeError(404, `Product not found: ${item.productId}`);
            }
            continue;
        }
        const nextStock = product.stock + direction * item.quantity;
        if (direction === -1 && nextStock < 0) {
            throw makeError(
                409,
                `Insufficient stock for ${product.name} (${product.id}). Available: ${product.stock}, requested: ${item.quantity}`
            );
        }
        product.stock = Math.max(0, nextStock);
        product.updatedAt = new Date().toISOString();
    }
};

const filterSalesByQuery = (sales, query) => {
    const { date, from, to, status, paymentMethod } = query;

    return sales.filter((sale) => {
        const saleDate = getDateKey(sale.timestamp);
        if (date && saleDate !== date) return false;
        if (from && saleDate < from) return false;
        if (to && saleDate > to) return false;
        if (status && sale.status !== status) return false;
        if (paymentMethod && sale.paymentMethod !== paymentMethod) return false;
        return true;
    });
};

app.get(
    '/api/sales',
    asyncHandler(async (req, res) => {
        if (req.query.date && !isValidDateKey(req.query.date)) {
            throw makeError(400, 'date must be in YYYY-MM-DD format');
        }
        if (req.query.from && !isValidDateKey(req.query.from)) {
            throw makeError(400, 'from must be in YYYY-MM-DD format');
        }
        if (req.query.to && !isValidDateKey(req.query.to)) {
            throw makeError(400, 'to must be in YYYY-MM-DD format');
        }

        const sales = await readData('sales.json');
        const filtered = filterSalesByQuery(sales, req.query);
        res.json({ status: 'success', count: filtered.length, sales: filtered });
    })
);

app.get(
    '/api/sales/:id',
    asyncHandler(async (req, res) => {
        const sales = await readData('sales.json');
        const sale = sales.find((s) => s.id === req.params.id);
        if (!sale) throw makeError(404, 'Sale not found');
        res.json({ status: 'success', sale });
    })
);

app.post(
    '/api/sales',
    asyncHandler(async (req, res) => {
        const body = req.body || {};

        // Support either items[] array or single-item shorthand { productId, quantity }
        const rawItems = Array.isArray(body.items)
            ? body.items
            : body.productId
              ? [{ productId: body.productId, quantity: body.quantity, unitPrice: body.unitPrice }]
              : [];

        if (rawItems.length === 0) {
            throw makeError(400, 'Provide at least one item in items[] or a productId and quantity');
        }

        const paymentMethod = typeof body.paymentMethod === 'string'
            ? body.paymentMethod.trim().toLowerCase()
            : 'cash';
        if (!VALID_PAYMENT_METHODS.includes(paymentMethod)) {
            throw makeError(400, `paymentMethod must be one of: ${VALID_PAYMENT_METHODS.join(', ')}`);
        }

        const discount = body.discount !== undefined ? toFiniteNumber(body.discount) : 0;
        if (Number.isNaN(discount) || discount < 0) {
            throw makeError(400, 'discount must be a non-negative number');
        }

        const customerName = typeof body.customerName === 'string' ? body.customerName.trim() : '';
        const customerPhone = typeof body.customerPhone === 'string' ? body.customerPhone.trim() : '';
        const note = typeof body.note === 'string' ? body.note.trim() : '';

        const saleRecord = await withLock(async () => {
            const products = await readData('products.json');
            const sales = await readData('sales.json');

            const lineItems = rawItems.map((entry, idx) => {
                if (!entry || !isNonEmptyString(entry.productId)) {
                    throw makeError(400, `items[${idx}].productId is required`);
                }
                const quantity = toFiniteNumber(entry.quantity);
                if (Number.isNaN(quantity) || quantity <= 0 || !Number.isInteger(quantity)) {
                    throw makeError(400, `items[${idx}].quantity must be a positive integer`);
                }
                const product = products.find((p) => p.id === entry.productId.trim());
                if (!product) {
                    throw makeError(404, `Product not found: ${entry.productId}`);
                }

                const unitPrice =
                    entry.unitPrice !== undefined ? toFiniteNumber(entry.unitPrice) : product.price;
                if (Number.isNaN(unitPrice) || unitPrice < 0) {
                    throw makeError(400, `items[${idx}].unitPrice must be a non-negative number`);
                }

                return {
                    productId: product.id,
                    name: product.name,
                    quantity,
                    unitPrice: Number(unitPrice.toFixed(2)),
                    unitCost: Number((product.costPrice || 0).toFixed(2)),
                    lineTotal: Number((unitPrice * quantity).toFixed(2))
                };
            });

            // Deduct stock after all items are validated
            adjustStockForItems(products, lineItems, -1);

            const subtotal = Number(lineItems.reduce((sum, item) => sum + item.lineTotal, 0).toFixed(2));
            if (discount > subtotal) {
                throw makeError(400, 'discount cannot exceed subtotal');
            }
            const total = Number((subtotal - discount).toFixed(2));
            const totalCost = Number(
                lineItems.reduce((sum, item) => sum + item.unitCost * item.quantity, 0).toFixed(2)
            );
            const now = new Date().toISOString();

            const record = {
                id: generateId('SALE'),
                timestamp: now,
                updatedAt: now,
                status: 'completed',
                paymentMethod,
                customerName,
                customerPhone,
                note,
                items: lineItems,
                subtotal,
                discount: Number(discount.toFixed(2)),
                total,
                totalCost,
                estimatedProfit: Number((total - totalCost).toFixed(2))
            };

            sales.push(record);
            await writeData('products.json', products);
            await writeData('sales.json', sales);
            return record;
        });

        res.status(201).json({
            status: 'success',
            message: 'Sale recorded and stock updated successfully',
            sale: saleRecord
        });
    })
);

app.patch(
    '/api/sales/:id',
    asyncHandler(async (req, res) => {
        const body = req.body || {};

        const updatedSale = await withLock(async () => {
            const products = await readData('products.json');
            const sales = await readData('sales.json');
            const index = sales.findIndex((s) => s.id === req.params.id);
            if (index === -1) throw makeError(404, 'Sale not found');

            const current = sales[index];
            const updates = {};

            if (body.paymentMethod !== undefined) {
                const pm = typeof body.paymentMethod === 'string' ? body.paymentMethod.trim().toLowerCase() : '';
                if (!VALID_PAYMENT_METHODS.includes(pm)) {
                    throw makeError(400, `paymentMethod must be one of: ${VALID_PAYMENT_METHODS.join(', ')}`);
                }
                updates.paymentMethod = pm;
            }

            if (body.customerName !== undefined) {
                updates.customerName = typeof body.customerName === 'string' ? body.customerName.trim() : '';
            }
            if (body.customerPhone !== undefined) {
                updates.customerPhone = typeof body.customerPhone === 'string' ? body.customerPhone.trim() : '';
            }
            if (body.note !== undefined) {
                updates.note = typeof body.note === 'string' ? body.note.trim() : '';
            }

            let stockChanged = false;
            if (body.status !== undefined) {
                const nextStatus = typeof body.status === 'string' ? body.status.trim().toLowerCase() : '';
                if (!VALID_SALE_STATUSES.includes(nextStatus)) {
                    throw makeError(400, `status must be one of: ${VALID_SALE_STATUSES.join(', ')}`);
                }

                const wasActive = current.status === 'completed' || current.status === 'pending';
                const willBeActive = nextStatus === 'completed' || nextStatus === 'pending';

                if (wasActive && !willBeActive && Array.isArray(current.items)) {
                    adjustStockForItems(products, current.items, +1);
                    stockChanged = true;
                } else if (!wasActive && willBeActive && Array.isArray(current.items)) {
                    adjustStockForItems(products, current.items, -1);
                    stockChanged = true;
                }
                updates.status = nextStatus;
            }

            if (Object.keys(updates).length === 0) {
                throw makeError(400, 'No valid fields provided for update');
            }

            const updated = {
                ...current,
                ...updates,
                id: current.id,
                timestamp: current.timestamp,
                updatedAt: new Date().toISOString()
            };

            sales[index] = updated;
            if (stockChanged) {
                await writeData('products.json', products);
            }
            await writeData('sales.json', sales);
            return updated;
        });

        res.json({
            status: 'success',
            message: 'Sale updated successfully',
            sale: updatedSale
        });
    })
);

app.delete(
    '/api/sales/:id',
    asyncHandler(async (req, res) => {
        const restoreStock = req.query.restoreStock !== 'false';

        const deleted = await withLock(async () => {
            const products = await readData('products.json');
            const sales = await readData('sales.json');
            const index = sales.findIndex((s) => s.id === req.params.id);
            if (index === -1) throw makeError(404, 'Sale not found');

            const [removed] = sales.splice(index, 1);
            const wasActive = removed.status === 'completed' || removed.status === 'pending';

            if (restoreStock && wasActive && Array.isArray(removed.items)) {
                adjustStockForItems(products, removed.items, +1);
                await writeData('products.json', products);
            }

            await writeData('sales.json', sales);
            return removed;
        });

        res.json({
            status: 'success',
            message: 'Sale deleted successfully',
            stockRestored: restoreStock && (deleted.status === 'completed' || deleted.status === 'pending'),
            sale: deleted
        });
    })
);

// ---------- Daily & Range Ledger Summaries ----------

const buildDailyLedger = (dateKey, daySales) => {
    let grossRevenue = 0;
    let totalDiscounts = 0;
    let netRevenue = 0;
    let totalCost = 0;
    let totalItemsSold = 0;
    let activeSalesCount = 0;
    let refundedOrCancelledCount = 0;

    const paymentBreakdown = {};
    const productStats = {};

    for (const sale of daySales) {
        if (sale.status === 'refunded' || sale.status === 'cancelled') {
            refundedOrCancelledCount += 1;
            continue;
        }

        activeSalesCount += 1;
        const saleSubtotal = toFiniteNumber(sale.subtotal) || toFiniteNumber(sale.total) || 0;
        const saleDiscount = toFiniteNumber(sale.discount) || 0;
        const saleTotal = toFiniteNumber(sale.total) || 0;
        const saleCost = toFiniteNumber(sale.totalCost) || 0;

        grossRevenue += saleSubtotal;
        totalDiscounts += saleDiscount;
        netRevenue += saleTotal;
        totalCost += saleCost;

        const method = sale.paymentMethod || 'other';
        paymentBreakdown[method] = Number(((paymentBreakdown[method] || 0) + saleTotal).toFixed(2));

        if (Array.isArray(sale.items)) {
            for (const item of sale.items) {
                totalItemsSold += item.quantity || 0;
                const key = item.productId || item.name || 'unknown';
                if (!productStats[key]) {
                    productStats[key] = {
                        productId: item.productId || null,
                        name: item.name || key,
                        quantitySold: 0,
                        revenue: 0
                    };
                }
                productStats[key].quantitySold += item.quantity || 0;
                productStats[key].revenue = Number(
                    (productStats[key].revenue + (item.lineTotal || 0)).toFixed(2)
                );
            }
        }
    }

    const topProducts = Object.values(productStats)
        .sort((a, b) => b.revenue - a.revenue)
        .slice(0, 10);

    return {
        date: dateKey,
        totalTransactions: daySales.length,
        activeSalesCount,
        refundedOrCancelledCount,
        totalItemsSold,
        grossRevenue: Number(grossRevenue.toFixed(2)),
        totalDiscounts: Number(totalDiscounts.toFixed(2)),
        netRevenue: Number(netRevenue.toFixed(2)),
        totalCost: Number(totalCost.toFixed(2)),
        estimatedProfit: Number((netRevenue - totalCost).toFixed(2)),
        paymentBreakdown,
        topProducts
    };
};

app.get(
    '/api/ledger/daily',
    asyncHandler(async (req, res) => {
        const dateKey = req.query.date ? String(req.query.date).trim() : getDateKey(new Date().toISOString());
        if (!isValidDateKey(dateKey)) {
            throw makeError(400, 'date must be in YYYY-MM-DD format');
        }

        const sales = await readData('sales.json');
        const daySales = sales.filter((sale) => getDateKey(sale.timestamp) === dateKey);

        res.json({
            status: 'success',
            ledger: buildDailyLedger(dateKey, daySales)
        });
    })
);

app.get(
    '/api/ledger/summary',
    asyncHandler(async (req, res) => {
        const { from, to } = req.query;
        if (from && !isValidDateKey(from)) {
            throw makeError(400, 'from must be in YYYY-MM-DD format');
        }
        if (to && !isValidDateKey(to)) {
            throw makeError(400, 'to must be in YYYY-MM-DD format');
        }

        const sales = await readData('sales.json');
        const filtered = filterSalesByQuery(sales, { from, to });

        const byDate = {};
        for (const sale of filtered) {
            const key = getDateKey(sale.timestamp);
            if (!byDate[key]) byDate[key] = [];
            byDate[key].push(sale);
        }

        const dailySummaries = Object.keys(byDate)
            .sort()
            .map((key) => buildDailyLedger(key, byDate[key]));

        const totals = dailySummaries.reduce(
            (acc, day) => {
                acc.activeSalesCount += day.activeSalesCount;
                acc.refundedOrCancelledCount += day.refundedOrCancelledCount;
                acc.totalItemsSold += day.totalItemsSold;
                acc.grossRevenue = Number((acc.grossRevenue + day.grossRevenue).toFixed(2));
                acc.totalDiscounts = Number((acc.totalDiscounts + day.totalDiscounts).toFixed(2));
                acc.netRevenue = Number((acc.netRevenue + day.netRevenue).toFixed(2));
                acc.totalCost = Number((acc.totalCost + day.totalCost).toFixed(2));
                acc.estimatedProfit = Number((acc.estimatedProfit + day.estimatedProfit).toFixed(2));
                return acc;
            },
            {
                activeSalesCount: 0,
                refundedOrCancelledCount: 0,
                totalItemsSold: 0,
                grossRevenue: 0,
                totalDiscounts: 0,
                netRevenue: 0,
                totalCost: 0,
                estimatedProfit: 0
            }
        );

        res.json({
            status: 'success',
            range: { from: from || null, to: to || null },
            days: dailySummaries.length,
            totals,
            dailySummaries
        });
    })
);

// ---------- 404 & Error Handling ----------

app.use('/api', (req, res) => {
    res.status(404).json({ status: 'error', message: `Endpoint not found: ${req.method} ${req.originalUrl}` });
});

app.use((err, req, res, next) => {
    if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
        return res.status(400).json({ status: 'error', message: 'Invalid JSON payload' });
    }
    const status = err && Number.isInteger(err.status) ? err.status : 500;
    if (status >= 500) {
        console.error(err.stack || err);
    }
    return res.status(status).json({
        status: 'error',
        message: status >= 500 ? 'Internal Server Error' : err.message
    });
});

// ---------- Server Initialization ----------

app.listen(PORT, () => {
    console.log(`[SALSABILAH CORE] Server running on port ${PORT}`);
    console.log(`[SALSABILAH CORE] Allowed CORS origins: ${effectiveOrigins.join(', ')}`);
});
