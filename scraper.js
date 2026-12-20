const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const { connect } = require('puppeteer-real-browser');

let useProxy = true;

// تنظیمات
const CONFIG = {
    CONCURRENT_SCRAPES: 2,
    BATCH_SIZE: 10,
    BATCH_DELAY: 3000,
    PAGE_TIMEOUT: 90000,
    WAIT_AFTER_LOAD: 5000
};

function getArgs() {
    const args = {};
    process.argv.slice(2).forEach(arg => {
        if (arg.startsWith('--')) {
            const [key, value] = arg.slice(2).split('=');
            args[key] = value;
        }
    });
    return args;
}

// ONLY_DOMAIN limits a manual run to one supplier. Empty means every product.
// Matching is on the source hostname (primary or secondary), not the store URL.
function normalizeDomainFilter(raw) {
    const value = String(raw || '').trim().toLowerCase();
    if (!value) return '';
    let host = value;
    if (host.includes('://')) {
        try {
            host = new URL(host).hostname.toLowerCase();
        } catch (e) {
            return '';
        }
    }
    host = host.split('/')[0].split('?')[0].split('#')[0].replace(/^\.+/, '').replace(/\.$/, '');
    if (host.startsWith('www.')) host = host.slice(4);
    return host;
}

function hostnameOf(rawUrl) {
    try {
        return new URL(String(rawUrl)).hostname.toLowerCase();
    } catch (e) {
        return '';
    }
}

function urlMatchesDomain(rawUrl, domain) {
    const host = hostnameOf(rawUrl);
    if (!host || !domain) return false;
    const bare = host.startsWith('www.') ? host.slice(4) : host;
    return bare === domain || bare.endsWith('.' + domain);
}

function productMatchesDomain(product, domain) {
    if (!domain) return true;
    if (!product) return false;
    return urlMatchesDomain(product.url, domain) || urlMatchesDomain(product.secondary_url, domain);
}

function selectProductsForRun(products, options = {}) {
    let selected = Array.isArray(products) ? products.slice() : [];
    if (options.targetIds) {
        const idSet = new Set(options.targetIds.map(id => String(id).trim()));
        selected = selected.filter(p => idSet.has(String(p.id)));
    }
    const onlyDomain = normalizeDomainFilter(options.onlyDomain);
    if (onlyDomain) {
        selected = selected.filter(p => productMatchesDomain(p, onlyDomain));
    }
    return selected;
}

function applyScrapedProduct(results, product, result) {
    const id = product.id;
    const isSkipped = result && result.error && String(result.error).includes('Skipped');
    if (isSkipped) {
        if (results[id]) delete results[id];
        return 'skipped';
    }
    results[id] = result;
    return result && result.success ? 'success' : 'fail';
}

function normalizeSize(rawSize, hostname) {
    const trimmed = String(rawSize).trim();
    if (!trimmed) return null;
    const lower = trimmed.toLowerCase();
    if (lower === 's-m') return 'S/M';
    if (lower === 'm-l') return 'M/L';
    if (lower === 'standart' || lower === 'one size' || lower === 'os') return 'Standart';

    const rangeMatch = trimmed.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rangeMatch) return rangeMatch[1] + '-' + rangeMatch[2];

    const fractionMatch = trimmed.match(/(\d+)\s*(-?\s*\d+\/\d+)/);
    if (fractionMatch) {
        return (fractionMatch[1] + ' ' + fractionMatch[2].replace('-', '')).replace(/\s+/g, ' ');
    }

    // Raketci slugs such as "us7.eur38" or "us6.5-eur37-5": the EU size follows "eur".
    const euMatch = trimmed.match(/eur?[\s._-]*(\d{2})(?:[.,_-](\d))?(?!\d)/i);
    if (euMatch) return euMatch[2] ? euMatch[1] + '.' + euMatch[2] : euMatch[1];

    const numbers = trimmed.match(/\b(\d+([.,]\d+)?)\b/g);
    if (numbers && numbers.length > 0) {
        const parsed = numbers.map(n => parseFloat(n.replace(',', '.')));
        return String(Math.max(...parsed));
    }
    return trimmed;
}

function parseTurkishPrice(rawPrice) {
    if (rawPrice === null || rawPrice === undefined || rawPrice === '') return null;
    if (typeof rawPrice === 'number') {
        return rawPrice > 0 ? Math.round(rawPrice) : null;
    }

    const str = String(rawPrice).trim();
    if (/^\d+$/.test(str)) {
        const val = parseInt(str, 10);
        return val > 0 ? val : null;
    }

    let clean = str.replace(/[^\d,\.]/g, '');
    if (!clean) return null;

    const commaIdx = clean.lastIndexOf(',');
    const dotIdx = clean.lastIndexOf('.');

    if (dotIdx !== -1 && commaIdx !== -1 && commaIdx > dotIdx) {
        clean = clean.replace(/\./g, '').replace(/,/g, '.');
    } else if (dotIdx !== -1 && commaIdx !== -1 && dotIdx > commaIdx) {
        clean = clean.replace(/,/g, '');
    } else if (commaIdx !== -1 && dotIdx === -1) {
        clean = clean.replace(/,/g, '.');
    } else if (dotIdx !== -1 && commaIdx === -1) {
        const afterDot = clean.slice(dotIdx + 1);
        if (afterDot.length === 3) {
            clean = clean.replace(/\./g, '');
        }
    }

    const num = parseFloat(clean);
    if (isNaN(num) || num <= 0) return null;
    return Math.round(num);
}

// ==========================================
// 🚀 اسکرپر مخصوص دکتلون
// ==========================================
async function scrapeDecathlon(browser, url) {
    const page = await browser.newPage();
    try {
        await page.setExtraHTTPHeaders({
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
            'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
            'Upgrade-Insecure-Requests': '1',
        });

        await page.emulateTimezone('Europe/Istanbul');
        await page.setViewport({ width: 1920, height: 1080 });

        console.log(`  🔄 Visiting Decathlon homepage first...`);
        await page.goto('https://www.decathlon.com.tr', {
            waitUntil: 'domcontentloaded',
            timeout: 30000
        });
        await new Promise(r => setTimeout(r, 2000 + Math.random() * 2000));

        console.log(`  🔄 Navigating to product page...`);
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await new Promise(r => setTimeout(r, 8000 + Math.random() * 4000));

        const isBlocked = await page.evaluate(() => {
            const title = document.title.toLowerCase();
            return title.includes('just a moment') || title.includes('attention required') || title.includes('cloudflare');
        });

        if (isBlocked) {
            console.log(`  ⏳ Cloudflare challenge detected, waiting extra 10s...`);
            await new Promise(r => setTimeout(r, 10000));
        }

        const dktString = await page.evaluate(() => {
            const scriptNode = document.getElementById('__dkt');
            if (!scriptNode) return null;
            const html = scriptNode.innerHTML;
            const startStr = '__DKT = ';
            const endStr = '__CONF =';
            const startIdx = html.indexOf(startStr);
            const endIdx = html.indexOf(endStr);
            if (startIdx !== -1 && endIdx !== -1) {
                let jsonText = html.substring(startIdx + startStr.length, endIdx).trim();
                if (jsonText.endsWith(';')) jsonText = jsonText.slice(0, -1);
                return jsonText;
            }
            return null;
        });

        await page.close();

        if (!dktString) return { success: false, error: "Decathlon __DKT not found (Cloudflare Blocked)" };

        const dktData = JSON.parse(dktString);
        const supermodelNode = dktData._ctx.data.find(item => item.type === 'Supermodel');

        if (!supermodelNode || !supermodelNode.data || !supermodelNode.data.models) {
            return { success: false, error: "Product models not found in Decathlon JSON" };
        }

        const urlObj = new URL(url);
        const targetModelId = urlObj.searchParams.get('mc');
        const targetModel = supermodelNode.data.models.find(m => m.modelId === targetModelId) || supermodelNode.data.models[0];

        let extractedStocks = {};
        let finalPrice = null;

        targetModel.skus.forEach(sku => {
            if (!finalPrice && sku.price) finalPrice = sku.price;
            const isOut = sku.isNotAvailable === true || sku.isNotAvailableOnline === true;
            extractedStocks[sku.size] = isOut ? 0 : 5;
        });

        const normalizedStocks = {};
        const hostname = urlObj.hostname;
        for (const [key, val] of Object.entries(extractedStocks)) {
            const normKey = normalizeSize(key, hostname);
            if (normKey) normalizedStocks[normKey] = val;
        }

        const price = parseTurkishPrice(finalPrice);
        console.log(`  ✅ Decathlon URL Scraped: ${Object.keys(normalizedStocks).length} sizes found.`);
        return { success: true, stocks: normalizedStocks, regular_price: price, offer_price: price };

    } catch (error) {
        try { await page.close(); } catch(e) {}
        return { success: false, error: "Decathlon Error: " + error.message };
    }
}

async function waitForCloudflare(page, timeoutMs = 30000) {
    const startTime = Date.now();
    let isBlocked = true;

    while (Date.now() - startTime < timeoutMs) {
        const title = (await page.title()).toLowerCase();
        isBlocked = title.includes('just a moment') || 
                    title.includes('attention required') || 
                    title.includes('cloudflare') || 
                    title.includes('bir dakika') || 
                    title.includes('lütfen');

        if (!isBlocked) {
            console.log(`  🎉 Cloudflare bypassed! Title changed to: "${await page.title()}"`);
            return true;
        }

        console.log(`  ⏳ Cloudflare challenge active (Title: "${await page.title()}"). Waiting 2s...`);
        await new Promise(r => setTimeout(r, 2000));
    }

    console.log(`  ⚠️ Cloudflare bypass timed out after ${timeoutMs / 1000}s.`);
    return false;
}

// ==========================================
// 👟 اسکرپر مخصوص کورای اسپور
// ==========================================
async function scrapeKorayspor(browser, url) {
    const page = await browser.newPage();
    try {
        await page.setExtraHTTPHeaders({
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
            'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
            'Upgrade-Insecure-Requests': '1',
        });

        await page.emulateTimezone('Europe/Istanbul');
        await page.setViewport({ width: 1920, height: 1080 });

        if (useProxy) {
            await page.authenticate({
                username: 'mehran',
                password: 'mehran75'
            });
        }

        console.log(`  🔄 Navigating to product page...`);
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        
        console.log(`  ⏳ Waiting 10s to let Cloudflare pass and DOM render...`);
        await new Promise(r => setTimeout(r, 10000));

        const hostname = new URL(page.url()).hostname;

        // ۱. استخراج مستقیم و ۱۰۰٪ دقیق از دکمه‌های سایز رندر شده در صفحه (DOM Evaluation)
        const domResult = await page.evaluate(() => {
            const sizeData = {};
            
            // پیدا کردن تمام دکمه‌های انتخاب سایز
            const buttons = document.querySelectorAll('button[data-test-id="available_size"], button[data-test-id="out_of_stock"], button[data-test-id^="prd_size_"], div[data-test-id="product_size_select"] ~ div button, .prd-detail-middle button');
            
            buttons.forEach(btn => {
                const clone = btn.cloneNode(true);
                clone.querySelectorAll('svg, span').forEach(el => el.remove());
                const sizeText = clone.textContent.trim();
                
                if (sizeText && sizeText.length <= 10 && !sizeText.includes('Beden') && !sizeText.includes('Hemen') && !sizeText.includes('Sepet') && !sizeText.includes('Listeye')) {
                    const testId = btn.getAttribute('data-test-id') || '';
                    const isOutOfStock = testId === 'out_of_stock' || 
                                         btn.classList.contains('disabled') || 
                                         btn.hasAttribute('disabled') || 
                                         btn.innerHTML.includes('after:rotate') || 
                                         btn.querySelector('svg.lucide-bell') !== null;
                    
                    sizeData[sizeText] = isOutOfStock ? 0 : 1;
                }
            });

            // استخراج داده‌های NEXT_DATA برای قیمت یا فال‌بک
            let nextProduct = null;
            try {
                const scriptNode = document.getElementById('__NEXT_DATA__');
                if (scriptNode) {
                    const nextData = JSON.parse(scriptNode.innerHTML);
                    nextProduct = nextData.props?.pageProps?.data?.response?.product || null;
                }
            } catch(e) {}

            return {
                domSizes: sizeData,
                nextProduct: nextProduct
            };
        });

        await page.close();

        let extractedStocks = domResult.domSizes || {};
        let regularPrice = null;
        let discountPrice = null;

        if (domResult.nextProduct) {
            const p = domResult.nextProduct;
            regularPrice = p.basePrice || p.salesPrice || null;
            discountPrice = p.discountPrice || null;

            // اگر دکمه‌های DOM به هر دلیلی خالی بودند، از ساختار بارکدهای NEXT_DATA استفاده کن
            if (Object.keys(extractedStocks).length === 0 && p.barcodes) {
                p.barcodes.forEach(bc => {
                    if (bc.stockTypeValues && bc.stockTypeValues[0]) {
                        const rawSize = bc.stockTypeValues[0].name;
                        let stockVal = 0;
                        if (p.stocksByBarcode) {
                            if (p.stocksByBarcode[bc.barcode] !== undefined) stockVal = p.stocksByBarcode[bc.barcode];
                            else if (p.stocksByBarcode[bc.id] !== undefined) stockVal = p.stocksByBarcode[bc.id];
                            else if (p.stocksByBarcode[bc.barcodeId] !== undefined) stockVal = p.stocksByBarcode[bc.barcodeId];
                            else if (bc.stock !== undefined) stockVal = bc.stock;
                        } else if (bc.stock !== undefined) {
                            stockVal = bc.stock;
                        }
                        extractedStocks[rawSize] = stockVal > 0 ? stockVal : 0;
                    }
                });
            }
        }

        const normalizedStocks = {};
        for (const [key, val] of Object.entries(extractedStocks)) {
            const normKey = normalizeSize(key, hostname);
            if (normKey) normalizedStocks[normKey] = val;
        }

        if (Object.keys(normalizedStocks).length === 0) {
            return { success: false, error: "Korayspor: No size buttons or barcodes found" };
        }

        const regular = parseTurkishPrice(regularPrice);
        let offer = parseTurkishPrice(discountPrice);
        if (regular && offer && offer >= regular) offer = null;

        console.log(`  ✅ Korayspor URL Scraped: ${Object.keys(normalizedStocks).length} sizes found.`);
        return { success: true, stocks: normalizedStocks, regular_price: regular, offer_price: offer };

    } catch (error) {
        try { await page.close(); } catch(e) {}
        return { success: false, error: "Korayspor Error: " + error.message };
    }
}

// ==========================================
// 🛒 اسکرپر استاندارد (سایر سایت‌ها)
// ==========================================
// Sportive publishes the discounted offer in Offer.price while exposing the
// original retail price as a Schema.org StrikethroughPrice specification.
async function scrapeSportive(browser, url) {
    const page = await browser.newPage();
    try {
        if (useProxy) {
            await page.authenticate({ username: 'mehran', password: 'mehran75' });
        }

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: CONFIG.PAGE_TIMEOUT });
        await page.waitForFunction(() =>
            document.querySelector('script[type="application/ld+json"]') ||
            document.querySelector('.product-offer-pill'), { timeout: 20000 }
        ).catch(() => {});
        await new Promise(resolve => setTimeout(resolve, CONFIG.WAIT_AFTER_LOAD));

        const result = await page.evaluate(() => {
            const products = [];
            for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
                try {
                    const parsed = JSON.parse(script.textContent || '');
                    const nodes = Array.isArray(parsed) ? parsed : (Array.isArray(parsed['@graph']) ? parsed['@graph'] : [parsed]);
                    for (const node of nodes) {
                        const types = Array.isArray(node?.['@type']) ? node['@type'] : [node?.['@type']];
                        if (types.includes('Product')) products.push(node);
                    }
                } catch (_) {}
            }

            const product = products.find(item => item.name && item.offers) || products[0];
            const offers = Array.isArray(product?.offers) ? product.offers : [product?.offers];
            let regularPrice = null;
            let offerPrice = null;
            for (const offer of offers) {
                const specs = Array.isArray(offer?.priceSpecification) ? offer.priceSpecification : [offer?.priceSpecification];
                const original = specs.find(spec => /strikethroughprice/i.test(String(spec?.priceType || '')));
                if (original?.price && Number(original.price) > 0) {
                    regularPrice = original.price;
                    offerPrice = offer.price || null;
                    break;
                }
            }

            // Sportive's public OG price is its non-discount retail price.
            const ogRetailPrice = document.querySelector('meta[property="og:price:amount"]')?.content || '';
            if (!regularPrice && Number(ogRetailPrice) > 0) regularPrice = ogRetailPrice;
            if (!regularPrice) {
                const current = offers.find(offer => Number(offer?.price) > 0)?.price;
                if (current) regularPrice = current;
            }

            const stocks = {};
            const sizePattern = /^(?:XS|S|M|L|XL|XXL|XXXL|2XL|3XL|4XL|5XL|\d{2}(?:[.,]\d)?|\d{1,2}\s*[-/]\s*\d{1,2})$/i;
            for (const element of document.querySelectorAll('button, [role="button"], [role="radio"], [role="option"]')) {
                // Low-stock sizes carry a badge in the button text, e.g. "36,5 Son Ürün" / "38 Son 2 Ürün".
                const text = (element.getAttribute('aria-label') || element.getAttribute('data-size') || element.innerText || '')
                    .trim().replace(/\s+/g, ' ').replace(/\s*Son\s*(?:\d+\s*)?Ürün.*$/i, '').trim();
                if (!sizePattern.test(text)) continue;
                const classes = typeof element.className === 'string' ? element.className : '';
                const soldOut = element.disabled || element.getAttribute('aria-disabled') === 'true' ||
                    /disabled|sold.?out|out.?of.?stock|unavailable|passive/i.test(classes) ||
                    element.getAttribute('data-test-id') === 'out_of_stock';
                stocks[text] = Math.max(stocks[text] || 0, soldOut ? 0 : 1);
            }

            return {
                regularPrice,
                offerPrice,
                stocks,
                inStock: offers.some(offer => /InStock/i.test(String(offer?.availability || '')))
            };
        });
        await page.close();

        const stocks = {};
        for (const [size, quantity] of Object.entries(result.stocks || {})) {
            const normalized = normalizeSize(size, new URL(url).hostname);
            if (normalized) stocks[normalized] = quantity;
        }
        if (!Object.keys(stocks).length) {
            return { success: false, error: 'Sportive: no size availability was exposed; skipping price/stock update' };
        }

        const regular = parseTurkishPrice(result.regularPrice);
        let offer = parseTurkishPrice(result.offerPrice);
        if (!regular) return { success: false, error: 'Sportive: original retail price was not verified' };
        if (offer && offer >= regular) offer = null;
        console.log(`  ✅ Sportive URL Scraped: Regular: ${regular}₺, Offer: ${offer || '-'}₺, Stock: ${JSON.stringify(stocks)}`);
        return { success: true, stocks, regular_price: regular, offer_price: offer };
    } catch (error) {
        try { await page.close(); } catch (_) {}
        return { success: false, error: 'Sportive Error: ' + error.message };
    }
}

async function scrapeProduct(browser, productObj, isSecondary = false) {
    const urlLabel = isSecondary ? "Secondary URL" : "Primary URL";
    console.log(`Scraping ${urlLabel} for product ${productObj.id}: ${productObj.url}`);

    const page = await browser.newPage();

    try {
        if (useProxy) {
            await page.authenticate({
                username: 'mehran',
                password: 'mehran75'
            });
        }

        try {
            await page.goto(productObj.url, { waitUntil: 'networkidle2', timeout: CONFIG.PAGE_TIMEOUT });
        } catch (navError) {
            throw new Error(`Navigation Error: ${navError.message}`);
        }

        await new Promise(resolve => setTimeout(resolve, CONFIG.WAIT_AFTER_LOAD));

        const hostname = new URL(page.url()).hostname;

        const result = await page.evaluate(() => {
            const match = document.body.innerHTML.match(/var productDetailModel = (.*?);/);
            if (!match) return { success: false, error: "Variable 'productDetailModel' NOT found" };

            try {
                const data = JSON.parse(match[1]);
                const stocks = {};

                let regularPrice = null;
                let offerPrice = null;

                const anaUrun = (data.products && data.products.find(p => p.anaUrun === true)) || (data.products && data.products[0]) || data.product || {};

                // استخراج قیمت‌ها از ساختار استاندارد Ticimax
                const satis = anaUrun.satisFiyatiStr || (anaUrun.satisFiyati && anaUrun.satisKDV ? (anaUrun.satisFiyati + anaUrun.satisKDV) : anaUrun.satisFiyati);
                const indirimli = anaUrun.indirimliFiyatiStr || (anaUrun.indirimliFiyati && anaUrun.indirimliKDV ? (anaUrun.indirimliFiyati + anaUrun.indirimliKDV) : anaUrun.indirimliFiyati);
                const piyasa = anaUrun.piyasaFiyatiStr || (anaUrun.piyasaFiyati && anaUrun.piyasaFiyatiKDV ? (anaUrun.piyasaFiyati + anaUrun.piyasaFiyatiKDV) : anaUrun.piyasaFiyati);

                if (anaUrun.indirimliFiyati && anaUrun.satisFiyati && anaUrun.indirimliFiyati > 0 && anaUrun.indirimliFiyati < anaUrun.satisFiyati) {
                    regularPrice = satis;
                    offerPrice = indirimli;
                } else if (anaUrun.piyasaFiyati && anaUrun.satisFiyati && anaUrun.piyasaFiyati > anaUrun.satisFiyati && anaUrun.satisFiyati > 0) {
                    regularPrice = piyasa;
                    offerPrice = satis;
                } else {
                    regularPrice = satis || data.productPriceKDVIncluded || data.productPriceStr;
                    offerPrice = null;
                }

                // فال‌بک از ساختار DOM در صورت نیاز
                if (!regularPrice) {
                    const priceEl = document.querySelector('#fiyat .spanFiyat, .PiyasafiyatiContent .spanFiyat, .spanFiyat');
                    const discountEl = document.querySelector('#indirimliFiyat .spanFiyat, .IndirimliFiyatContent .spanFiyat, .indirimliFiyat .spanFiyat');
                    if (priceEl && discountEl) {
                        regularPrice = priceEl.innerText.trim();
                        offerPrice = discountEl.innerText.trim();
                    } else if (priceEl) {
                        regularPrice = priceEl.innerText.trim();
                    }
                }

                if (data.productVariantData && Array.isArray(data.productVariantData) && data.productVariantData.length > 0) {
                    const stockMap = {};
                    if (data.products && Array.isArray(data.products)) {
                        data.products.forEach(p => {
                            if (p.id !== undefined && p.stokAdedi !== undefined) stockMap[p.id] = parseInt(p.stokAdedi);
                        });
                    }
                    data.productVariantData.forEach(variant => {
                        if (variant.tanim && variant.urunID !== undefined) stocks[variant.tanim] = stockMap[variant.urunID] || 0;
                    });
                } else if (data.product) {
                    stocks['Standart'] = parseInt(data.product.stokAdedi) || 0;
                } else {
                    return { success: false, error: "Unknown JSON structure" };
                }

                return { success: true, stocks, regularPrice, offerPrice };
            } catch (e) {
                return { success: false, error: "JSON Parse Error: " + e.message };
            }
        });

        await page.close();

        if (!result.success) return { success: false, error: result.error };

        const normalizedStocks = {};
        for (const [rawSize, stock] of Object.entries(result.stocks)) {
            const normalized = normalizeSize(rawSize, hostname);
            if (normalized) normalizedStocks[normalized] = stock;
        }

        const regular = parseTurkishPrice(result.regularPrice);
        let offer = parseTurkishPrice(result.offerPrice);
        if (offer && regular && offer >= regular) offer = null;

        console.log(`  ✅ ${urlLabel} Success: ${Object.keys(normalizedStocks).length} variants found. Price: ${regular} ₺`);
        return { success: true, stocks: normalizedStocks, regular_price: regular, offer_price: offer };
    } catch (error) {
        try { await page.close(); } catch(e){}
        return { success: false, error: error.message };
    }
}

async function scrapeTenisBurada(browser, url) {
    const page = await browser.newPage();
    try {
        if (useProxy) {
            await page.authenticate({ username: 'mehran', password: 'mehran75' });
        }

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await new Promise(r => setTimeout(r, 15000));
        
        const hostname = new URL(page.url()).hostname;
        
        const result = await page.evaluate(() => {
            let basePrice = 0;
            let salePrice = 0;
            const stockData = {};
            
            if (typeof window.PRODUCT_DATA !== 'undefined' && window.PRODUCT_DATA.length > 0) {
                const product = window.PRODUCT_DATA[0];
                basePrice = product.total_base_price || product.price || 0;
                salePrice = product.total_sale_price || product.sale_price || 0;
                
                if (window.PRODUCT_DATA.length > 1) {
                    window.PRODUCT_DATA.forEach(p => {
                        const size = p.variant1 || p.variant2 || p.subproduct_name || 'Standart';
                        stockData[size] = p.quantity > 0;
                    });
                } else if (typeof window.sub_products !== 'undefined' && window.sub_products.length > 0) {
                    window.sub_products.forEach(sp => {
                        const size = sp.variant1 || sp.variant2 || sp.name || sp.value || 'Standart';
                        stockData[size] = sp.stock > 0 || sp.quantity > 0;
                    });
                } else {
                    stockData['Standart'] = product.quantity > 0;
                }
            }
            
            if (Object.keys(stockData).length === 0 || (Object.keys(stockData).length === 1 && stockData['Standart'] !== undefined)) {
                let domFound = false;
                const variantLinks = document.querySelectorAll('a[data-id], .variant a, .size a, .beden a, .variantItem, [data-toggle="variant"]');
                variantLinks.forEach(a => {
                    const size = a.getAttribute('data-type') || a.innerText.trim();
                    const isOutOfStock = a.classList.contains('passive') || a.classList.contains('out-of-stock') || a.classList.contains('disabled') || a.getAttribute('data-instock') === '0' || a.getAttribute('data-stock') === '0';
                    if (size && size.length < 30) {
                        stockData[size.trim()] = !isOutOfStock;
                        domFound = true;
                    }
                });
                if (domFound) delete stockData['Standart'];
            }
            
            return { success: true, price: basePrice, offerPrice: salePrice, stocks: stockData };
        });
        
        await page.close();
        
        if (!result.success) return { success: false, error: result.error || "Extraction failed" };
        
        const normalizedStocks = {};
        for (const [rawSize, isStock] of Object.entries(result.stocks)) {
            const normalized = normalizeSize(rawSize, hostname);
            if (normalized) normalizedStocks[normalized] = isStock ? 1 : 0;
        }
        
        const regular = parseTurkishPrice(result.price);
        let offer = parseTurkishPrice(result.offerPrice);
        if (regular && offer && offer >= regular) offer = null;
        
        console.log(`  ✅ Tenisburada URL Scraped: ${Object.keys(normalizedStocks).length} sizes found.`);
        return { success: true, stocks: normalizedStocks, regular_price: regular, offer_price: offer };
        
    } catch (error) {
        try { await page.close(); } catch(e) {}
        return { success: false, error: "TenisBurada Error: " + error.message };
    }
}

// ==========================================
// 🎾 اسکرپر مخصوص اوپسار اسپورت (OpsarSport)
// ==========================================
async function scrapeOpsarSport(browser, url) {
    const page = await browser.newPage();
    try {
        if (useProxy) {
            await page.authenticate({ username: 'mehran', password: 'mehran75' });
        }

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await new Promise(r => setTimeout(r, 15000));
        
        const hostname = new URL(page.url()).hostname;
        
        const result = await page.evaluate(() => {
            let basePrice = 0;
            let salePrice = 0;
            const stockData = {};
            
            // Try to get price from pageParams (IdeaSoft)
            if (typeof pageParams !== 'undefined' && pageParams.product) {
                // In IdeaSoft, price is sometimes without tax, so we calculate it just in case
                const taxMultiplier = 1 + ((pageParams.product.tax || 0) / 100);
                const p1 = parseFloat(pageParams.product.priceWithCurrency || 0) * taxMultiplier;
                const p2 = parseFloat(pageParams.product.salePrice || 0) * taxMultiplier;
                
                if (p2 < p1 && p2 > 0) {
                    basePrice = p1;
                    salePrice = p2;
                } else {
                    basePrice = p1;
                    salePrice = 0; // No discount
                }
            }
            
            // Get sizes from DOM
            let domFound = false;
            const variantSpans = document.querySelectorAll('.variant-list .variant-text, .product-options .variant-text');
            variantSpans.forEach(span => {
                const size = span.innerText.trim();
                const isOutOfStock = span.classList.contains('passive') || span.classList.contains('disabled') || span.classList.contains('out-of-stock');
                if (size && size.length < 30) {
                    stockData[size] = !isOutOfStock;
                    domFound = true;
                }
            });
            
            if (!domFound && typeof pageParams !== 'undefined' && pageParams.product && pageParams.product.quantity) {
                stockData['Standart'] = pageParams.product.quantity > 0;
            }
            
            return { success: true, price: basePrice, offerPrice: salePrice, stocks: stockData };
        });
        
        await page.close();
        
        if (!result.success) return { success: false, error: result.error || "Extraction failed" };
        
        const normalizedStocks = {};
        for (const [rawSize, isStock] of Object.entries(result.stocks)) {
            const normalized = normalizeSize(rawSize, hostname);
            if (normalized) normalizedStocks[normalized] = isStock ? 1 : 0;
        }
        
        const regular = parseTurkishPrice(result.price);
        let offer = parseTurkishPrice(result.offerPrice);
        if (regular && offer && offer >= regular) offer = null;
        
        console.log(`  ✅ OpsarSport URL Scraped: ${Object.keys(normalizedStocks).length} sizes found.`);
        return { success: true, stocks: normalizedStocks, regular_price: regular, offer_price: offer };
        
    } catch (error) {
        try { await page.close(); } catch(e) {}
        return { success: false, error: "OpsarSport Error: " + error.message };
    }
}

// ==========================================
// 🏓 اسکرپر مخصوص راکت‌چی (Raketci)
// ==========================================
async function scrapeRaketci(browser, url) {
    const page = await browser.newPage();
    try {
        if (useProxy) {
            await page.authenticate({ username: 'mehran', password: 'mehran75' });
        }

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await new Promise(r => setTimeout(r, 10000));
        
        const hostname = new URL(page.url()).hostname;
        
        const result = await page.evaluate(() => {
            let basePrice = null;
            let salePrice = null;
            let stockData = {};
            
            // WooCommerce Variations Form Data
            const form = document.querySelector('form.variations_form');
            if (form) {
                const varData = form.getAttribute('data-product_variations');
                if (varData) {
                    try {
                        const variations = JSON.parse(varData);
                        variations.forEach(v => {
                            let size = '';
                            for (let key in v.attributes) {
                                if (v.attributes[key]) {
                                    size = v.attributes[key];
                                    break;
                                }
                            }
                            if (size) {
                                size = size.replace('-', '.');
                                stockData[size] = v.is_in_stock;
                            }
                            
                            // Prices from the first valid variation
                            if (basePrice === null) {
                                basePrice = v.display_regular_price || null;
                                salePrice = v.display_price || null;
                            }
                        });
                    } catch (e) {}
                }
            }
            
            // Fallback to WooCommerce DOM (Swatches)
            if (Object.keys(stockData).length === 0) {
                const lis = document.querySelectorAll('li.variable-item');
                lis.forEach(li => {
                    const title = li.getAttribute('data-title') || li.getAttribute('title');
                    let size = li.getAttribute('data-value') || title;
                    if (!size) {
                        const span = li.querySelector('.variable-item-span');
                        if (span) size = span.innerText.trim();
                    }
                    if (size) {
                        size = size.replace('-', '.');
                        const isOut = li.classList.contains('disabled');
                        stockData[size] = !isOut;
                    }
                });
            }
            
            // Fallback for simple products
            if (Object.keys(stockData).length === 0) {
                const outOfStockEl = document.querySelector('.out-of-stock');
                stockData['Standart'] = !outOfStockEl;
            }
            
            // Fallback for Price from DOM
            if (basePrice === null) {
                const priceWrapper = document.querySelector('.summary .price, .product-info .price, .price');
                if (priceWrapper) {
                    const del = priceWrapper.querySelector('del .amount');
                    const ins = priceWrapper.querySelector('ins .amount');
                    if (del && ins) {
                        basePrice = del.innerText;
                        salePrice = ins.innerText;
                    } else {
                        const amt = priceWrapper.querySelector('.amount');
                        if (amt) basePrice = amt.innerText;
                    }
                }
            }
            
            return { success: true, price: basePrice, offerPrice: salePrice, stocks: stockData };
        });
        
        await page.close();
        
        if (!result.success) return { success: false, error: result.error || "Extraction failed" };
        
        const normalizedStocks = {};
        for (const [rawSize, isStock] of Object.entries(result.stocks)) {
            const normalized = normalizeSize(rawSize, hostname);
            if (normalized) normalizedStocks[normalized] = isStock ? 1 : 0;
        }
        
        const regular = parseTurkishPrice(result.price);
        let offer = parseTurkishPrice(result.offerPrice);
        if (offer && regular && offer >= regular) offer = null;
        
        console.log(`  ✅ Raketci URL Scraped: ${Object.keys(normalizedStocks).length} sizes found.`);
        return { success: true, stocks: normalizedStocks, regular_price: regular, offer_price: offer };
        
    } catch (error) {
        try { await page.close(); } catch(e) {}
        return { success: false, error: "Raketci Error: " + error.message };
    }
}

// ==========================================
// 🏬 اسکرپر مخصوص اینتر اسپورت (Intersport)
// ==========================================
async function scrapeIntersport(browser, url) {
    console.log(`[${new Date().toISOString()}] Scraping Intersport: ${url}`);
    const page = await browser.newPage();
    try {
        if (useProxy) {
            await page.authenticate({ username: 'mehran', password: 'mehran75' });
        }

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        
        // منتظر لود شدن و بایپس احتمالی کلودفلر
        await new Promise(r => setTimeout(r, 8000));

        const isBlocked = await page.evaluate(() => {
            const title = (document.title || '').toLowerCase();
            return title.includes('just a moment') || title.includes('attention required') || title.includes('cloudflare') || title.includes('bir dakika') || title.includes('lütfen');
        });

        if (isBlocked) {
            console.log(`  ⏳ Cloudflare challenge detected, waiting extra 10s...`);
            await new Promise(r => setTimeout(r, 10000));
        }

        // منتظر لود شدن کامپوننت‌های اکینون و داده‌ها
        await page.waitForFunction(() => {
            return document.querySelectorAll('pz-variant-option, script[type="application/ld+json"], .price, .product-price, pz-price, .option.-size').length > 0;
        }, { timeout: 15000 }).catch(() => {});

        const hostname = new URL(page.url()).hostname;
        
        const result = await page.evaluate(() => {
            let basePrice = null;
            let salePrice = null;
            const stockData = {};
            
            // 1. استخراج قیمت از Structured Data (LD+JSON) با textContent
            try {
                const scripts = document.querySelectorAll('script[type="application/ld+json"]');
                scripts.forEach(s => {
                    const text = s.textContent || s.innerHTML;
                    if (!text) return;
                    try {
                        const data = JSON.parse(text);
                        if (data['@type'] === 'Product' && data.offers) {
                            const offers = Array.isArray(data.offers) ? data.offers[0] : data.offers;
                            if (offers && offers.price) {
                                basePrice = offers.price;
                                salePrice = basePrice;
                            }
                        }
                    } catch(e) {}
                });
            } catch(e) {}
            
            // 2. فال‌بک قیمت از ساختار DOM
            if (!basePrice) {
                const discountedEl = document.querySelector('.discounted-price');
                const currentEl = document.querySelector('.current-price');
                const pzPriceEl = document.querySelector('pz-price');
                const priceEl = document.querySelector('.price, .product-price, .price-row, .product-info__price, .price-info');
                
                if (discountedEl && currentEl) {
                    basePrice = discountedEl.innerText.trim();
                    salePrice = currentEl.innerText.trim();
                } else if (pzPriceEl) {
                    basePrice = pzPriceEl.innerText.trim();
                } else if (priceEl) {
                    basePrice = priceEl.innerText.trim();
                }
            }

            // 3. استخراج سایزها از ساختار Akinon (pz-variant-option)
            const variants = document.querySelectorAll('pz-variant-option');
            if (variants.length > 0) {
                variants.forEach(v => {
                    const size = v.getAttribute('label') || v.getAttribute('value') || v.innerText.trim();
                    if (!size) return;
                    
                    const urlAttr = v.getAttribute('url') || '';
                    const isSelectable = v.hasAttribute('selectable');
                    
                    let isStock = isSelectable;
                    
                    const currentPath = window.location.pathname.replace(/\/$/, '');
                    const variantPath = urlAttr.replace(/\/$/, '');
                    
                    if (!isSelectable && currentPath === variantPath) {
                         const addBtn = document.querySelector('pz-button[action="addProduct"], .js-add-to-basket, .add-to-cart, .btn-add-to-cart');
                         if (addBtn && !addBtn.hasAttribute('disabled')) {
                              isStock = true;
                         }
                    }
                    
                    if (stockData[size] === undefined || isStock) {
                        stockData[size] = isStock;
                    }
                });
            }

            // 4. فال‌بک سایزها از DOM عمومی
            if (Object.keys(stockData).length === 0) {
                const sizeButtons = document.querySelectorAll('.option.-size, .variant-size, .product-detail__variant, .size-selector option, label.size, button.size');
                sizeButtons.forEach(btn => {
                    const size = btn.getAttribute('data-label') || btn.getAttribute('data-size') || btn.innerText.trim();
                    if (size && size.length < 15) {
                        const isOutOfStock = btn.classList.contains('-disabled') || btn.classList.contains('disabled') || btn.classList.contains('passive') || btn.disabled || btn.getAttribute('data-stock') === '0';
                        if (stockData[size] === undefined || !isOutOfStock) {
                            stockData[size] = !isOutOfStock;
                        }
                    }
                });
            }
            
            return { success: true, price: basePrice, offerPrice: salePrice, stocks: stockData };
        });
        
        await page.close();

        if (!result.success) return { success: false, error: result.error || "Extraction failed" };
        
        const normalizedStocks = {};
        for (const [rawSize, isStock] of Object.entries(result.stocks)) {
            const normalized = normalizeSize(rawSize, hostname);
            if (normalized) normalizedStocks[normalized] = isStock ? 1 : 0;
        }
        
        const regular = parseTurkishPrice(result.price);
        let offer = parseTurkishPrice(result.offerPrice);
        if (offer && regular && offer >= regular) offer = null;
        
        console.log(`  ✅ Intersport URL Scraped: ${Object.keys(normalizedStocks).length} sizes found.`);
        return { success: true, stocks: normalizedStocks, regular_price: regular, offer_price: offer };
        
    } catch (error) {
        try { await page.close(); } catch(e) {}
        return { success: false, error: "Intersport Error: " + error.message };
    }
}

// ==========================================
// 🏃‍♂️ اسکرپر مخصوص اسپورت‌این (Sportinn)
// ==========================================
async function scrapeSportinn(browser, url) {
    const page = await browser.newPage();
    try {
        if (useProxy) {
            await page.authenticate({ username: 'mehran', password: 'mehran75' });
        }

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await new Promise(r => setTimeout(r, 10000));
        
        const hostname = new URL(page.url()).hostname;
        
        const result = await page.evaluate(() => {
            let basePrice = null;
            let salePrice = null;
            const stockData = {};
            
            // Sizes
            const variantLinks = document.querySelectorAll('a[data-variant], a[data-id]');
            variantLinks.forEach(a => {
                const size = a.getAttribute('data-variant') || a.innerText.trim();
                const isColor = !a.hasAttribute('data-group-id') && !a.classList.contains('box-border') && !a.querySelector('p');
                if (!isColor && size && size.length < 20) {
                    const isOutOfStock = a.classList.contains('passive') || a.classList.contains('disabled') || a.getAttribute('data-stock') === '0';
                    stockData[size] = !isOutOfStock;
                }
            });
            
            if (Object.keys(stockData).length === 0) {
                const isOutOfStock = !!document.querySelector('.out-of-stock');
                stockData['Standart'] = !isOutOfStock;
            }
            
            // Prices
            const priceEl = document.querySelector('.product-price');
            const discountEl = document.querySelector('.product-discount-price');
            const oldPriceEl = document.querySelector('.product-old-price');
            
            if (oldPriceEl && priceEl) {
                basePrice = oldPriceEl.innerText.trim();
                salePrice = priceEl.innerText.trim();
            } else if (discountEl && priceEl) {
                basePrice = priceEl.innerText.trim();
                salePrice = discountEl.innerText.trim();
            } else if (priceEl) {
                basePrice = priceEl.innerText.trim();
            }
            
            return { success: true, price: basePrice, offerPrice: salePrice, stocks: stockData };
        });
        
        await page.close();
        
        if (!result.success) return { success: false, error: result.error || "Extraction failed" };
        
        const normalizedStocks = {};
        for (const [rawSize, isStock] of Object.entries(result.stocks)) {
            const normalized = normalizeSize(rawSize, hostname);
            if (normalized) normalizedStocks[normalized] = isStock ? 1 : 0;
        }
        
        const regular = parseTurkishPrice(result.price);
        let offer = parseTurkishPrice(result.offerPrice);
        if (regular && offer && offer >= regular) offer = null;
        
        console.log(`  ✅ Sportinn URL Scraped: ${Object.keys(normalizedStocks).length} sizes found.`);
        return { success: true, stocks: normalizedStocks, regular_price: regular, offer_price: offer };
        
    } catch (error) {
        try { await page.close(); } catch(e) {}
        return { success: false, error: "Sportinn Error: " + error.message };
    }
}

// ==========================================
// 🏃‍♂️ اسکرپر مخصوص اسیکس (Asics)
// ==========================================
async function scrapeAsics(browser, url) {
    const page = await browser.newPage();
    try {
        if (useProxy) {
            await page.authenticate({ username: 'mehran', password: 'mehran75' });
        }

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await page.waitForFunction('typeof window.productDetailModel !== "undefined"', { timeout: 15000 }).catch(() => {});
        
        const hostname = new URL(page.url()).hostname;
        
        const result = await page.evaluate(() => {
            if (typeof window.productDetailModel === 'undefined' || !window.productDetailModel.products) {
                return { success: false, error: "productDetailModel not found" };
            }
            const d = window.productDetailModel;
            const stockData = {};
            
            d.products.forEach(p => {
                const variants = d.productVariantData.filter(v => v.urunID === p.id);
                variants.forEach(v => {
                    const size = v.tanim.trim();
                    const isColor = size.includes('/') || size.toLowerCase().includes('white') || size.toLowerCase().includes('black') || size.toLowerCase().includes('blue') || size.toLowerCase().includes('red');
                    if (!isColor && size.length < 20) {
                        stockData[size] = p.stokAdedi > 0;
                    }
                });
            });
            
            if (Object.keys(stockData).length === 0 && d.product) {
                stockData['Standart'] = d.product.stokAdedi > 0;
            }
            
            const basePrice = d.product.satisFiyatiStr || d.product.satisFiyati;
            const salePrice = d.product.indirimliFiyatiStr || d.product.indirimliFiyati;
            
            return { success: true, price: basePrice, offerPrice: salePrice, stocks: stockData };
        });
        
        await page.close();
        
        if (!result.success) return { success: false, error: result.error || "Extraction failed" };
        
        const normalizedStocks = {};
        for (const [rawSize, isStock] of Object.entries(result.stocks)) {
            const normalized = normalizeSize(rawSize, hostname);
            if (normalized) normalizedStocks[normalized] = isStock ? 1 : 0;
        }
        
        const regular = parseTurkishPrice(result.price);
        let offer = parseTurkishPrice(result.offerPrice);
        if (regular && offer && offer >= regular) offer = null;
        
        console.log(`  ✅ Asics URL Scraped: ${Object.keys(normalizedStocks).length} sizes found.`);
        return { success: true, stocks: normalizedStocks, regular_price: regular, offer_price: offer };
        
    } catch (error) {
        try { await page.close(); } catch(e) {}
        return { success: false, error: "Asics Error: " + error.message };
    }
}

// ==========================================
// 🏃‍♂️ اسکرپر مخصوص آدیداس (Adidas)
// ==========================================
async function scrapeAdidas(browser, url) {
    const page = await browser.newPage();
    try {
        if (useProxy) {
            await page.authenticate({ username: 'mehran', password: 'mehran75' });
        }

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await page.waitForFunction('document.getElementById("__NEXT_DATA__") !== null', { timeout: 15000 }).catch(() => {});
        
        const hostname = new URL(page.url()).hostname;
        
        const urlParts = url.split('/');
        let productId = urlParts[urlParts.length - 1].replace('.html', '').trim();
        if (!productId) productId = urlParts[urlParts.length - 2].replace('.html', '').trim();
        
        const result = await page.evaluate(async (productId) => {
            let basePrice = null;
            let salePrice = null;
            const stockData = {};
            
            // 1. Get Price from __NEXT_DATA__
            try {
                const nextDataEl = document.getElementById('__NEXT_DATA__');
                if (nextDataEl) {
                    const nextData = JSON.parse(nextDataEl.innerText);
                    let foundProduct = null;
                    function findProd(obj) {
                        if (!obj || typeof obj !== 'object' || foundProduct) return;
                        if (obj.id === productId && obj.pricing_information) {
                            foundProduct = obj;
                            return;
                        }
                        for (let k in obj) {
                            if (typeof obj[k] === 'object') findProd(obj[k]);
                        }
                    }
                    findProd(nextData);
                    
                    if (foundProduct && foundProduct.pricing_information) {
                        if (Array.isArray(foundProduct.pricing_information)) {
                            const original = foundProduct.pricing_information.find(p => p.type === 'original' || p.type === 'standard');
                            const sale = foundProduct.pricing_information.find(p => p.type === 'sale');
                            if (original) basePrice = original.value;
                            if (sale) salePrice = sale.value;
                        } else {
                            basePrice = foundProduct.pricing_information.standard_price;
                            salePrice = foundProduct.pricing_information.sale_price;
                        }
                    }
                }
            } catch(e) {}
            
            // 2. Fetch Availability via API
            try {
                const res = await fetch(`https://www.adidas.com.tr/api/products/${productId}/availability`);
                if (res.ok) {
                    const availData = await res.json();
                    if (availData && availData.variation_list) {
                        availData.variation_list.forEach(v => {
                            if (v.size) {
                                const isStock = v.availability_status === 'IN_STOCK' || v.availability > 0;
                                stockData[v.size] = isStock;
                            }
                        });
                    }
                }
            } catch(e) {}
            
            // 3. Fallback to DOM parsing for sizes
            if (Object.keys(stockData).length === 0) {
                const sizeButtons = document.querySelectorAll('button[class*="size"], button.gl-label, .size-selector button');
                sizeButtons.forEach(btn => {
                    const size = btn.innerText.trim();
                    if (size && size.length < 20) {
                        const isOutOfStock = btn.classList.contains('gl-label--disabled') || btn.disabled || btn.getAttribute('aria-disabled') === 'true';
                        stockData[size] = !isOutOfStock;
                    }
                });
            }
            
            // 4. Fallback for price from DOM
            if (!basePrice) {
                const priceEl = document.querySelector('.gl-price-item--crossed, .gl-price-item');
                const saleEl = document.querySelector('.gl-price-item--sale');
                if (priceEl && saleEl) {
                    basePrice = priceEl.innerText.trim();
                    salePrice = saleEl.innerText.trim();
                } else if (priceEl) {
                    basePrice = priceEl.innerText.trim();
                }
            }
            
            return { success: true, price: basePrice, offerPrice: salePrice, stocks: stockData };
        }, productId);
        
        await page.close();
        
        if (!result.success) return { success: false, error: result.error || "Extraction failed" };
        
        const normalizedStocks = {};
        for (const [rawSize, isStock] of Object.entries(result.stocks)) {
            const normalized = normalizeSize(rawSize, hostname);
            if (normalized) normalizedStocks[normalized] = isStock ? 1 : 0;
        }
        
        const regular = parseTurkishPrice(result.price);
        let offer = parseTurkishPrice(result.offerPrice);
        if (regular && offer && offer >= regular) offer = null;
        
        console.log(`  ✅ Adidas URL Scraped: ${Object.keys(normalizedStocks).length} sizes found.`);
        return { success: true, stocks: normalizedStocks, regular_price: regular, offer_price: offer };
        
    } catch (error) {
        try { await page.close(); } catch(e) {}
        return { success: false, error: "Adidas Error: " + error.message };
    }
}

// ==========================================
// 🧱 اسکرپر مخصوص لگو (LEGO.tr)
// ==========================================
async function scrapeLegoTr(browser, url) {
    const page = await browser.newPage();
    try {
        await page.setExtraHTTPHeaders({
            'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
            'Upgrade-Insecure-Requests': '1',
        });
        await page.setViewport({ width: 1920, height: 1080 });

        if (useProxy) {
            await page.authenticate({
                username: 'mehran',
                password: 'mehran75'
            });
        }

        console.log(`  🔄 Navigating to LEGO product page...`);
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await new Promise(r => setTimeout(r, 6000));

        const hostname = new URL(page.url()).hostname;

        const result = await page.evaluate(() => {
            let regularPrice = 0;
            let offerPrice = null;
            const stockData = {};

            // 1. بررسی آبجکت PRODUCT_DATA
            let pd = null;
            const scriptElements = Array.from(document.querySelectorAll('script'));
            for (const s of scriptElements) {
                const text = s.innerHTML || '';
                const m = text.match(/PRODUCT_DATA\.push\(JSON\.parse\('([\s\S]+?)'\)\);/);
                if (m) {
                    try {
                        const decoded = m[1]
                            .replace(/\\'/g, "'")
                            .replace(/\\\\"/g, '"')
                            .replace(/\\"/g, '"')
                            .replace(/\\\\u([0-9a-fA-F]{4})/g, (_, c) => String.fromCharCode(parseInt(c, 16)))
                            .replace(/\\u([0-9a-fA-F]{4})/g, (_, c) => String.fromCharCode(parseInt(c, 16)));
                        pd = JSON.parse(decoded);
                        break;
                    } catch(e) {}
                }
            }

            // 2. استخراج قیمت‌ها
            if (pd) {
                const baseP = pd.total_base_price || pd.old_price || pd.base_price || pd.total_price || pd.price;
                const saleP = pd.total_sale_price || pd.sale_price;
                if (baseP && saleP && saleP < baseP) {
                    regularPrice = baseP;
                    offerPrice = saleP;
                } else {
                    regularPrice = baseP || saleP;
                    offerPrice = null;
                }
            }

            const notDiscountedEl = document.querySelector('.product-price-not-discounted');
            if (notDiscountedEl && notDiscountedEl.innerText.trim()) {
                regularPrice = notDiscountedEl.innerText.trim();
            }

            const vatIncludedEl = document.querySelector('#product-price-vat-include');
            if (vatIncludedEl && vatIncludedEl.value && !regularPrice) {
                regularPrice = vatIncludedEl.value;
            }

            const currentPriceEl = document.querySelector('.product-current-price .product-price, .product-price');
            if (currentPriceEl && currentPriceEl.innerText.trim()) {
                if (notDiscountedEl) {
                    offerPrice = currentPriceEl.innerText.trim();
                } else if (!regularPrice) {
                    regularPrice = currentPriceEl.innerText.trim();
                }
            }

            // 3. بررسی موجودی انبار
            if (pd) {
                const qty = typeof pd.quantity === 'number' ? pd.quantity : 0;
                const inStock = qty > 0 || pd.available === true || pd.available === 'true' || pd.available === 1;
                stockData['Standart'] = inStock ? (qty > 0 ? qty : 5) : 0;
            } else {
                const metaAvail = document.querySelector('meta[property="product:availability"]');
                const isMetaInStock = metaAvail && metaAvail.content && metaAvail.content.toLowerCase().includes('in stock');
                const isOutOfStock = !!document.querySelector('.out-of-stock, .tuken-btn, [data-stock="0"]');
                stockData['Standart'] = (!isOutOfStock || isMetaInStock) ? 5 : 0;
            }

            return {
                success: true,
                regularPrice,
                offerPrice,
                stocks: stockData
            };
        });

        await page.close();

        if (!result.success) return { success: false, error: "LEGO.tr Extraction Failed" };

        const normalizedStocks = {};
        for (const [rawSize, qty] of Object.entries(result.stocks)) {
            const normalized = normalizeSize(rawSize, hostname);
            if (normalized) normalizedStocks[normalized] = qty;
        }

        const regular = parseTurkishPrice(result.regularPrice);
        let offer = parseTurkishPrice(result.offerPrice);
        if (regular && offer && offer >= regular) offer = null;

        console.log(`  ✅ LEGO.tr URL Scraped: Regular: ${regular}₺, Offer: ${offer || '-'}₺, Stock: ${JSON.stringify(normalizedStocks)}`);
        return { success: true, stocks: normalizedStocks, regular_price: regular, offer_price: offer };

    } catch (error) {
        try { await page.close(); } catch(e) {}
        return { success: false, error: "LEGO.tr Error: " + error.message };
    }
}

// ==========================================
// 🛍️ اسکرپر مخصوص بوینر (Boyner)
// ==========================================
async function scrapeBoyner(browser, url) {
    const page = await browser.newPage();
    try {
        if (useProxy) {
            await page.authenticate({ username: 'mehran', password: 'mehran75' });
        }

        await page.setExtraHTTPHeaders({
            'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
            'Upgrade-Insecure-Requests': '1',
        });

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        
        await waitForCloudflare(page, 30000);
        await new Promise(r => setTimeout(r, 4000));

        const hostname = new URL(page.url()).hostname;

        const result = await page.evaluate(() => {
            let basePrice = null;
            let salePrice = null;
            const stockData = {};

            // 1. استخراج از تگ __NEXT_DATA__
            try {
                const nextDataEl = document.getElementById('__NEXT_DATA__');
                if (nextDataEl && nextDataEl.innerText) {
                    const nextData = JSON.parse(nextDataEl.innerText);

                    let productNode = null;
                    function findProductNode(obj, depth = 0) {
                        if (!obj || typeof obj !== 'object' || productNode || depth > 12) return;
                        if (obj.ProductId && Array.isArray(obj.Variants)) {
                            productNode = obj;
                            return;
                        }
                        for (const k of Object.keys(obj)) {
                            findProductNode(obj[k], depth + 1);
                        }
                    }
                    findProductNode(nextData);

                    if (productNode) {
                        // استخراج قیمت
                        if (productNode.PriceInfo) {
                            const p = productNode.PriceInfo;
                            if (p.OldPrice && p.Price) {
                                basePrice = p.OldPrice;
                                salePrice = p.Price;
                            } else if (p.Price) {
                                basePrice = p.Price;
                                salePrice = null;
                            }
                        } else if (Array.isArray(productNode.Merchants) && productNode.Merchants.length > 0) {
                            const sel = productNode.Merchants.find(m => m.IsSelected) || productNode.Merchants[0];
                            if (sel && sel.PriceInfo) {
                                if (sel.PriceInfo.OldPrice && sel.PriceInfo.Price) {
                                    basePrice = sel.PriceInfo.OldPrice;
                                    salePrice = sel.PriceInfo.Price;
                                } else if (sel.PriceInfo.Price) {
                                    basePrice = sel.PriceInfo.Price;
                                }
                            }
                        }

                        // استخراج موجودی سایزها
                        if (Array.isArray(productNode.Variants) && productNode.Variants.length > 0) {
                            productNode.Variants.forEach(v => {
                                const sizeName = v.Name || v.Size || 'Standart';
                                const qty = typeof v.StockCount === 'number' ? v.StockCount : (v.StockInfoType === 'NoStock' ? 0 : 1);
                                stockData[sizeName] = qty;
                            });
                        } else {
                            stockData['Standart'] = 1;
                        }
                    }
                }
            } catch (e) {}

            // 2. Fallback از DOM برای سایزها
            if (Object.keys(stockData).length === 0) {
                const options = document.querySelectorAll('.b-select-option, [class*="selectSizeOption"]');
                options.forEach(opt => {
                    const textEl = opt.querySelector('p, h5, span') || opt;
                    let text = textEl.innerText ? textEl.innerText.trim() : '';
                    if (text) {
                        const isOut = opt.classList.contains('b-select-option--disabled') || 
                                      opt.innerText.includes('Tükendi') || 
                                      opt.getAttribute('aria-disabled') === 'true';
                        const cleanSize = text.replace(/-?\s*Tükendi/gi, '').trim();
                        if (cleanSize && cleanSize.length < 20) {
                            stockData[cleanSize] = isOut ? 0 : 1;
                        }
                    }
                });
            }

            // 3. Fallback از DOM برای قیمت‌ها
            if (!basePrice) {
                const mainPriceEl = document.querySelector('[class*="priceMain"], [class*="priceLeft"] h2, .price_priceMain__DrVVQ');
                const oldPriceEl = document.querySelector('[class*="priceOld"], [class*="oldPrice"]');
                if (mainPriceEl && oldPriceEl) {
                    basePrice = oldPriceEl.innerText.trim();
                    salePrice = mainPriceEl.innerText.trim();
                } else if (mainPriceEl) {
                    basePrice = mainPriceEl.innerText.trim();
                }
            }

            if (Object.keys(stockData).length === 0 && !basePrice) {
                return { success: false, error: "Boyner data not found in JSON or DOM" };
            }

            return { success: true, price: basePrice, offerPrice: salePrice, stocks: stockData };
        });

        await page.close();

        if (!result.success) return { success: false, error: result.error || "Boyner extraction failed" };

        const normalizedStocks = {};
        for (const [rawSize, qty] of Object.entries(result.stocks)) {
            const normalized = normalizeSize(rawSize, hostname);
            if (normalized) normalizedStocks[normalized] = parseInt(qty) || 0;
        }

        const regular = parseTurkishPrice(result.price);
        let offer = parseTurkishPrice(result.offerPrice);
        if (regular && offer && offer >= regular) offer = null;

        console.log(`  ✅ Boyner URL Scraped: Regular: ${regular}₺, Offer: ${offer || '-'}₺, Stock: ${JSON.stringify(normalizedStocks)}`);
        return { success: true, stocks: normalizedStocks, regular_price: regular, offer_price: offer };

    } catch (error) {
        try { await page.close(); } catch(e) {}
        return { success: false, error: "Boyner Error: " + error.message };
    }
}

// ==========================================
// 🎾 اسکرپر مخصوص کورت‌مکس (Courtmax)
// ==========================================
async function scrapeCourtmax(browser, url) {
    const page = await browser.newPage();
    try {
        await page.setExtraHTTPHeaders({
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
            'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
            'Upgrade-Insecure-Requests': '1'
        });

        await page.emulateTimezone('Europe/Istanbul');
        await page.setViewport({ width: 1920, height: 1080 });

        if (useProxy) {
            await page.authenticate({
                username: 'mehran',
                password: 'mehran75'
            });
        }

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });

        await waitForCloudflare(page, 30000);
        await new Promise(r => setTimeout(r, 4000));

        const hostname = new URL(page.url()).hostname;

        const result = await page.evaluate(() => {
            const match = document.body.innerHTML.match(/var productDetailModel = (.*?);/);
            if (!match) return { success: false, error: "Variable 'productDetailModel' NOT found" };

            try {
                const data = JSON.parse(match[1]);
                const stocks = {};

                let regularPrice = null;
                let offerPrice = null;

                const anaUrun = (data.products && data.products.find(p => p.anaUrun === true)) || (data.products && data.products[0]) || data.product || {};

                // استخراج قیمت‌ها از ساختار استاندارد Ticimax
                const satis = anaUrun.satisFiyatiStr || (anaUrun.satisFiyati && anaUrun.satisKDV ? (anaUrun.satisFiyati + anaUrun.satisKDV) : anaUrun.satisFiyati);
                const indirimli = anaUrun.indirimliFiyatiStr || (anaUrun.indirimliFiyati && anaUrun.indirimliKDV ? (anaUrun.indirimliFiyati + anaUrun.indirimliKDV) : anaUrun.indirimliFiyati);
                const piyasa = anaUrun.piyasaFiyatiStr || (anaUrun.piyasaFiyati && anaUrun.piyasaFiyatiKDV ? (anaUrun.piyasaFiyati + anaUrun.piyasaFiyatiKDV) : anaUrun.piyasaFiyati);

                if (anaUrun.indirimliFiyati && anaUrun.satisFiyati && anaUrun.indirimliFiyati > 0 && anaUrun.indirimliFiyati < anaUrun.satisFiyati) {
                    regularPrice = satis;
                    offerPrice = indirimli;
                } else if (anaUrun.piyasaFiyati && anaUrun.satisFiyati && anaUrun.piyasaFiyati > anaUrun.satisFiyati && anaUrun.satisFiyati > 0) {
                    regularPrice = piyasa;
                    offerPrice = satis;
                } else {
                    regularPrice = satis || data.productPriceKDVIncluded || data.productPriceStr;
                    offerPrice = null;
                }

                // فال‌بک از ساختار DOM در صورت نیاز
                if (!regularPrice) {
                    const priceEl = document.querySelector('#fiyat .spanFiyat, .PiyasafiyatiContent .spanFiyat, .spanFiyat');
                    const discountEl = document.querySelector('#indirimliFiyat .spanFiyat, .IndirimliFiyatContent .spanFiyat, .indirimliFiyat .spanFiyat');
                    if (priceEl && discountEl) {
                        regularPrice = priceEl.innerText.trim();
                        offerPrice = discountEl.innerText.trim();
                    } else if (priceEl) {
                        regularPrice = priceEl.innerText.trim();
                    }
                }

                if (data.productVariantData && Array.isArray(data.productVariantData) && data.productVariantData.length > 0) {
                    const stockMap = {};
                    if (data.products && Array.isArray(data.products)) {
                        data.products.forEach(p => {
                            const pId = p.id !== undefined ? p.id : p.urunID;
                            if (pId !== undefined && p.stokAdedi !== undefined) stockMap[pId] = parseInt(p.stokAdedi);
                        });
                    }
                    data.productVariantData.forEach(variant => {
                        const vUrunId = variant.urunID !== undefined ? variant.urunID : variant.id;
                        if (variant.tanim && vUrunId !== undefined) {
                            stocks[variant.tanim] = stockMap[vUrunId] !== undefined ? stockMap[vUrunId] : (parseInt(variant.stokAdedi) || 0);
                        }
                    });
                } else if (data.product) {
                    stocks['Standart'] = parseInt(data.product.stokAdedi) || 0;
                } else {
                    return { success: false, error: "Unknown JSON structure" };
                }

                return { success: true, stocks, regularPrice, offerPrice };
            } catch (e) {
                return { success: false, error: "JSON Parse Error: " + e.message };
            }
        });

        await page.close();

        if (!result.success) return { success: false, error: result.error };

        const normalizedStocks = {};
        for (const [rawSize, stock] of Object.entries(result.stocks)) {
            const normalized = normalizeSize(rawSize, hostname);
            if (normalized) normalizedStocks[normalized] = stock;
        }

        const regular = parseTurkishPrice(result.regularPrice);
        let offer = parseTurkishPrice(result.offerPrice);
        if (offer && regular && offer >= regular) offer = null;

        console.log(`  ✅ Courtmax URL Scraped: Regular: ${regular}₺, Offer: ${offer || '-'}₺, Stock: ${JSON.stringify(normalizedStocks)}`);
        return { success: true, stocks: normalizedStocks, regular_price: regular, offer_price: offer };

    } catch (error) {
        try { await page.close(); } catch(e) {}
        return { success: false, error: "Courtmax Error: " + error.message };
    }
}

// ==========================================
// 👟 اسکرپر مخصوص SPX (Akinon)
// صفحات محصول ?format=json می‌دهند. موجودی هر سایز در
// variants[attribute_key=integration_first_size].options[].product.stock است.
// سایزهایی که SPX عرضه نمی‌کند در خروجی نمی‌آیند؛ سایز تمام‌شده ۰ است.
// ==========================================
function parseSpxJson(text) {
    if (!text || typeof text !== 'string') return null;
    const cleaned = text.replace(/^\uFEFF/, '').trim();
    let data;
    try {
        data = JSON.parse(cleaned);
    } catch (e) {
        const start = cleaned.indexOf('{');
        const end = cleaned.lastIndexOf('}');
        if (start === -1 || end <= start) return null;
        try {
            data = JSON.parse(cleaned.slice(start, end + 1));
        } catch (err) {
            return null;
        }
    }
    if (!data || !data.product || typeof data.product !== 'object') return null;

    const variants = Array.isArray(data.variants) ? data.variants : [];
    const sizeVariant = variants.find(v => v && v.attribute_key === 'integration_first_size')
        || variants.find(v => {
            if (!v) return false;
            const key = String(v.attribute_key || '');
            const name = String(v.attribute_name || '');
            if (/color|renk/i.test(key) || /color|renk/i.test(name)) return false;
            return /size|beden/i.test(key) || /size|beden/i.test(name);
        });

    const options = sizeVariant && Array.isArray(sizeVariant.options) ? sizeVariant.options : [];
    const stocks = {};

    const quantityOf = (option) => {
        const product = (option && option.product) || {};
        const raw = product.stock;
        if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
            const qty = parseInt(raw, 10);
            if (!isNaN(qty)) return qty > 0 ? qty : 0;
        }
        return option && option.in_stock ? 1 : 0;
    };

    if (options.length) {
        options.forEach(option => {
            const label = String((option && (option.label || option.value)) || '').trim();
            if (!label) return;
            stocks[label] = Math.max(stocks[label] || 0, quantityOf(option));
        });
        if (!Object.keys(stocks).length) return null;
    } else {
        stocks['Standart'] = quantityOf({ in_stock: data.product.in_stock || data.in_stock, product: data.product });
    }

    const product = data.product;
    const hasRetail = product.retail_price !== undefined && product.retail_price !== null && product.retail_price !== '';
    const hasCurrent = product.price !== undefined && product.price !== null && product.price !== '';
    let regularPrice = null;
    let offerPrice = null;
    if (hasRetail && hasCurrent) {
        regularPrice = product.retail_price;
        offerPrice = product.price;
    } else if (hasCurrent || hasRetail) {
        regularPrice = hasCurrent ? product.price : product.retail_price;
    } else if (options.length) {
        for (const option of options) {
            const variantProduct = option && option.product;
            if (!variantProduct) continue;
            if (variantProduct.retail_price || variantProduct.price) {
                regularPrice = variantProduct.retail_price || variantProduct.price;
                offerPrice = variantProduct.retail_price ? variantProduct.price : null;
                break;
            }
        }
    }

    return { success: true, stocks, regularPrice, offerPrice, source: 'json' };
}

function extractSpxDom() {
    const stocks = {};
    const nodes = document.querySelectorAll('a.product__size-variant.js-variant');
    nodes.forEach(anchor => {
        const sizeEl = anchor.querySelector('.product__variant--size');
        const label = (anchor.getAttribute('data-variant-value') || (sizeEl && sizeEl.textContent) || anchor.textContent || '').trim();
        if (!label || label.length > 20) return;
        const text = (anchor.textContent || '').toLowerCase();
        const soldOut = anchor.classList.contains('disabled')
            || anchor.getAttribute('aria-disabled') === 'true'
            || text.includes('tükendi')
            || text.includes('tukendi');
        stocks[label] = Math.max(stocks[label] || 0, soldOut ? 0 : 1);
    });

    let regularPrice = null;
    let offerPrice = null;
    const scripts = document.querySelectorAll('script');
    for (const script of scripts) {
        const src = script.textContent || '';
        if (!src.includes('unit_price')) continue;
        const unit = src.match(/"unit_price"\s*:\s*([0-9]+(?:\.[0-9]+)?)/);
        const sale = src.match(/"unit_sale_price"\s*:\s*([0-9]+(?:\.[0-9]+)?)/);
        if (unit) {
            regularPrice = unit[1];
            offerPrice = sale ? sale[1] : null;
            break;
        }
    }
    if (!regularPrice) {
        const priceEl = document.querySelector('.product__price');
        if (priceEl && priceEl.textContent.trim()) regularPrice = priceEl.textContent.trim();
    }
    if (!regularPrice) {
        const og = document.querySelector('meta[property="og:price:amount"]');
        if (og && og.content) regularPrice = og.content;
    }

    if (!Object.keys(stocks).length) {
        const cartBtn = document.querySelector('.off-stock button, button.pz-button__add-to-cart');
        if (cartBtn) {
            const text = (cartBtn.textContent || '').toLowerCase();
            const soldOut = cartBtn.disabled || text.includes('tükendi') || text.includes('tukendi');
            stocks['Standart'] = soldOut ? 0 : 1;
        }
    }

    if (!Object.keys(stocks).length) return { success: false, error: 'SPX size variants not found' };
    return { success: true, stocks, regularPrice, offerPrice, source: 'dom' };
}

const SPX_HEADER_SETS = [
    {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'application/json,text/html;q=0.8,*/*;q=0.5',
        'Accept-Language': 'tr-TR,tr;q=0.9,en;q=0.8'
    },
    {
        'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': '*/*',
        'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7'
    }
];

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function isSpxNetworkError(error) {
    const msg = String((error && (error.code || error.message)) || error || '');
    return /timed out|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ECONNABORTED|socket hang up|ERR_TIMED_OUT|EPIPE/i.test(msg);
}

function decodeProxyPart(value) {
    try { return decodeURIComponent(value || ''); } catch (e) { return value || ''; }
}

function spxSetupHint(error) {
    if (String(process.env.SPX_PROXY_URL || '').trim()) return '';
    if (!isSpxNetworkError(error)) return '';
    return ' Set repository secret SPX_PROXY_URL to a proxy that can reach www.spx.com.tr (http://USER:PASS@HOST:PORT or socks5://USER:PASS@HOST:PORT).';
}

function onceWithTimeout(emitter, event, timeoutMs, message) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            if (emitter.destroy) emitter.destroy();
            reject(Object.assign(new Error(message), { code: 'ETIMEDOUT' }));
        }, timeoutMs);
        const finish = (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (err) reject(err);
            else resolve();
        };
        emitter.once(event, () => finish());
        emitter.once('error', finish);
    });
}

function createByteReader(socket) {
    let buffer = Buffer.alloc(0);
    const waiters = [];
    const onData = (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        while (waiters.length && buffer.length >= waiters[0].n) {
            const waiter = waiters.shift();
            const out = buffer.slice(0, waiter.n);
            buffer = buffer.slice(waiter.n);
            waiter.resolve(out);
        }
    };
    const onError = (err) => {
        waiters.splice(0).forEach(waiter => waiter.reject(err));
    };
    socket.on('data', onData);
    socket.on('error', onError);
    return {
        read(n) {
            if (buffer.length >= n) {
                const out = buffer.slice(0, n);
                buffer = buffer.slice(n);
                return Promise.resolve(out);
            }
            return new Promise((resolve, reject) => waiters.push({ n, resolve, reject }));
        },
        detach() {
            socket.removeListener('data', onData);
            socket.removeListener('error', onError);
            if (buffer.length) socket.unshift(buffer);
            buffer = Buffer.alloc(0);
        }
    };
}

function httpConnect(proxy, host, port, timeoutMs) {
    return new Promise((resolve, reject) => {
        const secureProxy = proxy.protocol === 'https:';
        const headers = { Host: host + ':' + port };
        const user = decodeProxyPart(proxy.username);
        if (user) {
            const pass = decodeProxyPart(proxy.password);
            headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(user + ':' + pass).toString('base64');
        }
        const req = (secureProxy ? https : http).request({
            host: proxy.hostname,
            port: proxy.port || (secureProxy ? 443 : 80),
            method: 'CONNECT',
            path: host + ':' + port,
            headers,
            timeout: timeoutMs
        });
        req.once('connect', (res, socket) => {
            if (res.statusCode !== 200) {
                socket.destroy();
                reject(new Error('SPX proxy CONNECT failed: HTTP ' + res.statusCode));
                return;
            }
            socket.resume();
            resolve(socket);
        });
        req.once('timeout', () => req.destroy(Object.assign(new Error('SPX proxy timed out'), { code: 'ETIMEDOUT' })));
        req.once('error', reject);
        req.end();
    });
}

async function socks5Connect(proxy, host, port, timeoutMs) {
    const socket = net.connect({ host: proxy.hostname, port: Number(proxy.port || 1080) });
    const timer = setTimeout(() => {
        socket.destroy(Object.assign(new Error('SPX proxy timed out'), { code: 'ETIMEDOUT' }));
    }, timeoutMs);
    try {
        await onceWithTimeout(socket, 'connect', timeoutMs, 'SPX proxy timed out');
        const reader = createByteReader(socket);
        const user = decodeProxyPart(proxy.username);
        const pass = decodeProxyPart(proxy.password);
        socket.write(user ? Buffer.from([0x05, 0x01, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
        const greeting = await reader.read(2);
        if (greeting[0] !== 0x05) throw new Error('SPX proxy is not SOCKS5');
        if (greeting[1] === 0x02) {
            const userBuf = Buffer.from(user);
            const passBuf = Buffer.from(pass);
            socket.write(Buffer.concat([Buffer.from([0x01, userBuf.length]), userBuf, Buffer.from([passBuf.length]), passBuf]));
            const auth = await reader.read(2);
            if (auth[1] !== 0x00) throw new Error('SPX proxy authentication failed');
        } else if (greeting[1] !== 0x00) {
            throw new Error('SPX proxy has no supported auth method');
        }
        const hostBuf = Buffer.from(host);
        const request = Buffer.alloc(7 + hostBuf.length);
        request[0] = 0x05;
        request[1] = 0x01;
        request[2] = 0x00;
        request[3] = 0x03;
        request[4] = hostBuf.length;
        hostBuf.copy(request, 5);
        request.writeUInt16BE(port, 5 + hostBuf.length);
        socket.write(request);
        const head = await reader.read(4);
        if (head[1] !== 0x00) throw new Error('SPX proxy CONNECT failed: SOCKS ' + head[1]);
        if (head[3] === 0x01) await reader.read(6);
        else if (head[3] === 0x04) await reader.read(18);
        else if (head[3] === 0x03) {
            const len = (await reader.read(1))[0];
            await reader.read(len + 2);
        } else {
            throw new Error('SPX proxy returned an unknown address');
        }
        reader.detach();
        return socket;
    } catch (error) {
        socket.destroy();
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

function tlsWrap(socket, servername, timeoutMs) {
    return new Promise((resolve, reject) => {
        const tlsSocket = tls.connect({ socket, servername });
        const timer = setTimeout(() => {
            tlsSocket.destroy();
            reject(Object.assign(new Error('SPX TLS timed out'), { code: 'ETIMEDOUT' }));
        }, timeoutMs);
        tlsSocket.once('secureConnect', () => { clearTimeout(timer); resolve(tlsSocket); });
        tlsSocket.once('error', (err) => { clearTimeout(timer); reject(err); });
    });
}

function readHttpResponse(socket, timeoutMs) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let done = false;
        const timer = setTimeout(() => finish(Object.assign(new Error('SPX request timed out'), { code: 'ETIMEDOUT' })), timeoutMs);
        const finish = (err, value) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            socket.removeListener('data', onData);
            socket.removeListener('end', onEnd);
            socket.removeListener('error', onError);
            if (err) {
                socket.destroy();
                reject(err);
            } else {
                socket.destroy();
                resolve(value);
            }
        };
        const onError = (err) => finish(err);
        const onEnd = () => parse(true);
        const onData = (chunk) => { chunks.push(chunk); parse(false); };
        socket.on('data', onData);
        socket.on('end', onEnd);
        socket.on('error', onError);

        function parse(ended) {
            if (done) return;
            const buf = Buffer.concat(chunks);
            const sep = buf.indexOf('\r\n\r\n');
            if (sep === -1) {
                if (ended) finish(new Error('SPX response ended before headers'));
                return;
            }
            const headerText = buf.slice(0, sep).toString('utf8');
            const lines = headerText.split('\r\n');
            const status = parseInt((lines[0] || '').split(' ')[1], 10);
            const headers = {};
            lines.slice(1).forEach(line => {
                const idx = line.indexOf(':');
                if (idx === -1) return;
                headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
            });
            const rawBody = buf.slice(sep + 4);
            let body = null;
            if (/chunked/i.test(headers['transfer-encoding'] || '')) {
                body = decodeChunked(rawBody);
                if (!body && !ended) return;
                if (!body) return finish(new Error('SPX response truncated'));
            } else if (headers['content-length'] != null) {
                const len = parseInt(headers['content-length'], 10);
                if (rawBody.length < len) {
                    if (ended) return finish(new Error('SPX response truncated'));
                    return;
                }
                body = rawBody.slice(0, len);
            } else if (ended) {
                body = rawBody;
            } else {
                return;
            }
            finish(null, { status, headers, body: body.toString('utf8') });
        }
    });
}

function decodeChunked(buf) {
    const parts = [];
    let offset = 0;
    while (offset < buf.length) {
        const lineEnd = buf.indexOf('\r\n', offset);
        if (lineEnd === -1) return null;
        const size = parseInt(buf.slice(offset, lineEnd).toString('utf8').split(';')[0], 16);
        if (isNaN(size)) return null;
        if (size === 0) return Buffer.concat(parts);
        const start = lineEnd + 2;
        if (buf.length < start + size + 2) return null;
        parts.push(buf.slice(start, start + size));
        offset = start + size + 2;
    }
    return null;
}

function directGet(target, headers, timeoutMs) {
    return new Promise((resolve, reject) => {
        const req = https.request({
            hostname: target.hostname,
            port: target.port || 443,
            path: (target.pathname || '/') + target.search,
            method: 'GET',
            headers: Object.assign({ Host: target.hostname, Connection: 'close', 'Accept-Encoding': 'identity' }, headers),
            timeout: timeoutMs
        }, (res) => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => {
                const headersOut = {};
                Object.entries(res.headers).forEach(([key, value]) => {
                    headersOut[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
                });
                resolve({ status: res.statusCode, headers: headersOut, body: Buffer.concat(chunks).toString('utf8') });
            });
        });
        req.once('timeout', () => req.destroy(Object.assign(new Error('SPX request timed out'), { code: 'ETIMEDOUT' })));
        req.once('error', reject);
        req.end();
    });
}

async function proxiedGet(target, proxyUrl, headers, timeoutMs) {
    let proxy;
    try {
        proxy = new URL(proxyUrl);
    } catch (e) {
        throw new Error('SPX_PROXY_URL is not a valid URL');
    }
    const kind = proxy.protocol.replace(':', '').toLowerCase();
    const port = Number(target.port || 443);
    let socket;
    if (kind === 'http' || kind === 'https') {
        socket = await httpConnect(proxy, target.hostname, port, timeoutMs);
    } else if (kind.startsWith('socks')) {
        socket = await socks5Connect(proxy, target.hostname, port, timeoutMs);
    } else {
        throw new Error('SPX_PROXY_URL must start with http:// or socks5://');
    }
    const tlsSocket = await tlsWrap(socket, target.hostname, timeoutMs);
    const headerLines = Object.entries(Object.assign({
        Host: target.hostname,
        Connection: 'close',
        'Accept-Encoding': 'identity'
    }, headers)).map(([key, value]) => key + ': ' + value).join('\r\n');
    const path = (target.pathname || '/') + target.search;
    tlsSocket.write('GET ' + path + ' HTTP/1.1\r\n' + headerLines + '\r\n\r\n');
    return readHttpResponse(tlsSocket, timeoutMs);
}

async function fetchSpxFollowing(startUrl, proxyUrl, headers, timeoutMs) {
    let current = new URL(startUrl);
    for (let hop = 0; hop < 5; hop++) {
        const response = proxyUrl
            ? await proxiedGet(current, proxyUrl, headers, timeoutMs)
            : await directGet(current, headers, timeoutMs);
        if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.location) {
            current = new URL(response.headers.location, current);
            if (/spx\.com\.tr$/i.test(current.hostname.replace(/^www\./, ''))) {
                current.searchParams.set('format', 'json');
            }
            continue;
        }
        if (response.status === 429 || response.status === 503) {
            throw Object.assign(new Error('SPX HTTP ' + response.status), { code: 'ECONNRESET' });
        }
        return response;
    }
    throw new Error('SPX redirected too many times');
}

async function fetchSpxWithRetries(startUrl, proxyUrl) {
    let lastError;
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const response = await fetchSpxFollowing(startUrl, proxyUrl, SPX_HEADER_SETS[attempt % SPX_HEADER_SETS.length], 15000);
            response.via = proxyUrl ? 'json-proxy' : 'json-direct';
            return response;
        } catch (error) {
            lastError = error;
            if (!isSpxNetworkError(error) || attempt === 2) break;
            await sleep(1000 * (attempt + 1));
        }
    }
    throw lastError;
}

async function fetchSpxProduct(rawUrl) {
    const target = new URL(rawUrl);
    target.hash = '';
    target.searchParams.set('format', 'json');
    const proxyUrl = String(process.env.SPX_PROXY_URL || '').trim();
    if (proxyUrl) {
        try {
            return await fetchSpxWithRetries(target, proxyUrl);
        } catch (proxyError) {
            try {
                return await fetchSpxWithRetries(target, '');
            } catch (directError) {
                throw new Error('proxy: ' + proxyError.message + ' | direct: ' + directError.message);
            }
        }
    }
    return fetchSpxWithRetries(target, '');
}

function finalizeSpxResult(result, hostname) {
    const normalizedStocks = {};
    for (const [rawSize, stock] of Object.entries(result.stocks || {})) {
        const normalized = normalizeSize(rawSize, hostname);
        if (!normalized) continue;
        const qty = Number(stock);
        normalizedStocks[normalized] = Math.max(normalizedStocks[normalized] || 0, Number.isFinite(qty) && qty > 0 ? qty : 0);
    }
    if (!Object.keys(normalizedStocks).length) {
        return { success: false, error: 'SPX Error: no sizes found' };
    }
    const regular = parseTurkishPrice(result.regularPrice);
    let offer = parseTurkishPrice(result.offerPrice);
    if (offer && regular && offer >= regular) offer = null;
    if (!regular) return { success: false, error: 'SPX Error: price not found' };
    console.log(`  ✅ SPX URL Scraped (${result.source || 'json'}): Regular: ${regular}₺, Offer: ${offer || '-'}₺, Stock: ${JSON.stringify(normalizedStocks)}`);
    return { success: true, stocks: normalizedStocks, regular_price: regular, offer_price: offer };
}

async function scrapeSpxByFetch(url) {
    let response;
    try {
        response = await fetchSpxProduct(url);
    } catch (error) {
        return { success: false, error: 'SPX Error: ' + error.message + spxSetupHint(error) };
    }
    const parsed = parseSpxJson(response.body);
    if (!parsed || !parsed.success) return null;
    parsed.source = response.via || 'json';
    let hostname = 'www.spx.com.tr';
    try { hostname = new URL(url).hostname; } catch (e) {}
    return finalizeSpxResult(parsed, hostname);
}

async function scrapeSpx(browser, url) {
    const fetched = await scrapeSpxByFetch(url);
    if (fetched) return fetched;
    if (!browser) {
        return { success: false, error: 'SPX Error: product JSON was not returned' };
    }

    const page = await browser.newPage();
    try {
        if (useProxy) {
            await page.authenticate({ username: 'mehran', password: 'mehran75' });
        }

        const productUrl = new URL(url);
        productUrl.hash = '';

        await page.goto(productUrl.toString(), { waitUntil: 'domcontentloaded', timeout: 60000 });

        const title = ((await page.title()) || '').toLowerCase();
        if (title.includes('just a moment') || title.includes('attention required') || title.includes('cloudflare') || title.includes('bir dakika') || title.includes('lütfen')) {
            await waitForCloudflare(page, 30000);
        }

        const hostname = (() => {
            try { return new URL(page.url()).hostname; } catch (e) { return productUrl.hostname; }
        })();

        const pageFetch = await page.evaluate(async () => {
            try {
                const target = new URL(location.href);
                target.searchParams.set('format', 'json');
                const response = await fetch(target.toString(), {
                    credentials: 'same-origin',
                    headers: { 'Accept': 'application/json' }
                });
                return { ok: response.ok, status: response.status, text: await response.text() };
            } catch (error) {
                return { ok: false, status: 0, error: String(error), text: '' };
            }
        });

        let result = (pageFetch && pageFetch.ok) ? parseSpxJson(pageFetch.text) : null;
        if (!result || !result.success) {
            const dom = await page.evaluate(extractSpxDom);
            if (dom && dom.success) result = dom;
        }

        if (!result || !result.success) {
            const reason = (pageFetch && (pageFetch.error || (pageFetch.ok ? 'unrecognized product JSON' : ('HTTP ' + pageFetch.status)))) || 'product data not found';
            return { success: false, error: 'SPX Error: ' + reason };
        }

        return finalizeSpxResult(result, hostname);
    } catch (error) {
        return { success: false, error: 'SPX Error: ' + error.message };
    } finally {
        try { await page.close(); } catch (e) {}
    }
}

// ==========================================
// 🚀 اسکرپر مخصوص های‌فایو (high5.com.tr)
// ==========================================
// high5 یک سایت Next.js است؛ دیتای محصول (قیمت و موجودی هر سایز) داخل RSC payload
// خود صفحه قرار دارد و نیازی به مرورگر نیست. آی‌پی VPS توسط CloudFront های‌فایو
// بلاک می‌شود، پس صفحه اول از مسیر ورکر Cloudflare پروژه (sport24-proxy) گرفته
// می‌شود و اگر نشد، فچ مستقیم امتحان می‌شود.
const HIGH5_PROXY_BASE = 'https://sport24-proxy.mehranyavari877.workers.dev/';

async function fetchHigh5Html(url) {
    const headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
        'Accept-Language': 'tr-TR,tr;q=0.9'
    };
    const attempts = [url, HIGH5_PROXY_BASE + url];
    let lastError = '';
    for (const target of attempts) {
        try {
            const res = await fetch(target, { headers, redirect: 'follow' });
            const text = await res.text();
            if (res.ok && text && text.includes('self.__next_f')) return text;
            lastError = 'HTTP ' + res.status;
        } catch (e) {
            lastError = e.message;
        }
    }
    throw new Error('صفحه high5 دریافت نشد (' + lastError + ')');
}

function parseHigh5Data(html) {
    // بخشی از دیتا (JSON-LD) داخل RSC به‌صورت escape‌شده می‌آید؛ اول unescape می‌کنیم.
    html = String(html).replace(/\\"/g, '"');
    const out = { price: null, oldPrice: null, sizes: [] };
    let m = html.match(/"offers":\{"@type":"Offer","price":([\d.]+)/);
    if (m) out.price = parseFloat(m[1]);
    if (!out.price) {
        m = html.match(/"priceValue":([\d.]+)/);
        if (m) out.price = parseFloat(m[1]);
    }
    m = html.match(/"oldPriceValue":([\d.]+)/);
    if (m) out.oldPrice = parseFloat(m[1]);

    // دو شکل مختلف payload دیده شده؛ هر دو الگو خوانده و بر اساس سایز ادغام می‌شوند.
    const bySize = new Map();
    const addSize = (size, stock) => {
        size = String(size || '').trim();
        if (!size) return;
        const qty = Number.isFinite(stock) && stock > 0 ? stock : 0;
        bySize.set(size, Math.max(bySize.get(size) || 0, qty));
    };

    const variantRe = /"stockQuantity":(\d+),"stockStatus":"(\d+)","barcode":"[^"]*","variantId":"\d+","stockCode":"[^"]*"[^}]*?"size":"([^"]+)"/g;
    let v;
    while ((v = variantRe.exec(html)) !== null) {
        addSize(v[3], v[2] === '1' ? parseInt(v[1], 10) : 0);
    }

    const varianterRe = /"gtin":"[^"]*","inStock":(true|false),"stock":(\d+),"varianterAttributes":\[\{"attributeName":"(?:Beden|Numara)","attributeId":"[^"]+","name":"([^"]+)"\}\]/g;
    while ((v = varianterRe.exec(html)) !== null) {
        addSize(v[3], v[1] === 'true' ? parseInt(v[2], 10) : 0);
    }

    out.sizes = [...bySize.entries()].map(([size, stock]) => ({ size, stock }));
    return out;
}

async function scrapeHigh5(browser, url) {
    try {
        const html = await fetchHigh5Html(url);
        if (/request blocked/i.test(html) && !html.includes('self.__next_f')) {
            return { success: false, error: 'High5 Error: blocked by CloudFront' };
        }

        const data = parseHigh5Data(html);
        if (!data.price) {
            return { success: false, error: 'High5 Error: price not found' };
        }

        const normalizedStocks = {};
        for (const variant of data.sizes) {
            const normalized = normalizeSize(variant.size, 'www.high5.com.tr');
            if (!normalized) continue;
            const qty = Number(variant.stock);
            normalizedStocks[normalized] = Math.max(normalizedStocks[normalized] || 0, Number.isFinite(qty) && qty > 0 ? qty : 0);
        }

        if (!Object.keys(normalizedStocks).length) {
            return { success: false, error: 'High5 Error: no sizes found' };
        }

        let regular = parseTurkishPrice(data.price);
        let offer = null;
        const old = parseTurkishPrice(data.oldPrice);
        if (old && regular && old > regular) {
            offer = regular;
            regular = old;
        }
        if (!regular) return { success: false, error: 'High5 Error: price not found' };

        console.log(`  ✅ High5 URL Scraped: Regular: ${regular}₺, Offer: ${offer || '-'}₺, Stock: ${JSON.stringify(normalizedStocks)}`);
        return { success: true, stocks: normalizedStocks, regular_price: regular, offer_price: offer };
    } catch (error) {
        return { success: false, error: 'High5 Error: ' + error.message };
    }
}

function getEffectivePrice(scrapeData) {
    if (!scrapeData || !scrapeData.success) return 0;
    const reg = typeof scrapeData.regular_price === 'number' ? scrapeData.regular_price : parseFloat(scrapeData.regular_price) || 0;
    const off = typeof scrapeData.offer_price === 'number' ? scrapeData.offer_price : parseFloat(scrapeData.offer_price) || 0;
    return Math.max(reg, off);
}

async function processProduct(browser, product) {
        // Decathlon is blocked by Cloudflare on GitHub runners; the VPS updater handles these products.
    const isDecathlon = u => String(u || '').toLowerCase().includes('decathlon');
    if (isDecathlon(product.url) && (!product.secondary_url || isDecathlon(product.secondary_url))) {
        return { success: false, error: 'Skipped: Decathlon is updated by the VPS updater' };
    }
    let primaryData = { success: false, error: "No Primary URL", stocks: {} };
    let secondaryData = { success: false, error: "No Secondary URL", stocks: {} };

    if (product.url) {
        if (/sportive\.com\.tr/i.test(product.url)) {
            console.log(`Scraping Primary URL for product ${product.id} (Sportive Engine)`);
            primaryData = await scrapeSportive(browser, product.url);
        } else if (product.url.toLowerCase().includes('decathlon')) {
            console.log(`Scraping Primary URL for product ${product.id} (Decathlon Engine)`);
            primaryData = await scrapeDecathlon(browser, product.url);
        } else if (product.url.toLowerCase().includes('korayspor')) {
            console.log(`Scraping Primary URL for product ${product.id} (Korayspor Engine)`);
            primaryData = await scrapeKorayspor(browser, product.url);
        } else if (product.url.toLowerCase().includes('lego.tr')) {
            console.log(`Scraping Primary URL for product ${product.id} (LEGO.tr Engine)`);
            primaryData = await scrapeLegoTr(browser, product.url);
        } else if (product.url.toLowerCase().includes('tenisburada.com')) {
            console.log(`Scraping Primary URL for product ${product.id} (Tenisburada Engine)`);
            primaryData = await scrapeTenisBurada(browser, product.url);
        } else if (product.url.toLowerCase().includes('opsarsport.com')) {
            console.log(`Scraping Primary URL for product ${product.id} (OpsarSport Engine)`);
            primaryData = await scrapeOpsarSport(browser, product.url);
        } else if (product.url.toLowerCase().includes('raketci.com')) {
            console.log(`Scraping Primary URL for product ${product.id} (Raketci Engine)`);
            primaryData = await scrapeRaketci(browser, product.url);
        } else if (product.url.toLowerCase().includes('sportinn.com.tr')) {
            console.log(`Scraping Primary URL for product ${product.id} (Sportinn Engine)`);
            primaryData = await scrapeSportinn(browser, product.url);
        } else if (product.url.toLowerCase().includes('asics.com.tr')) {
            console.log(`Scraping Primary URL for product ${product.id} (Asics Engine)`);
            primaryData = await scrapeAsics(browser, product.url);
        } else if (product.url.toLowerCase().includes('intersport.com.tr')) {
            console.log(`Scraping Primary URL for product ${product.id} (Intersport Engine)`);
            primaryData = await scrapeIntersport(browser, product.url);
        } else if (product.url.toLowerCase().includes('adidas.com.tr')) {
            console.log(`Scraping Primary URL for product ${product.id} (Adidas Engine)`);
            primaryData = await scrapeAdidas(browser, product.url);
        } else if (product.url.toLowerCase().includes('boyner.com.tr')) {
            console.log(`Scraping Primary URL for product ${product.id} (Boyner Engine)`);
            primaryData = await scrapeBoyner(browser, product.url);
        } else if (product.url.toLowerCase().includes('courtmax.com.tr')) {
            console.log(`Scraping Primary URL for product ${product.id} (Courtmax Engine)`);
            primaryData = await scrapeCourtmax(browser, product.url);
        } else if (product.url.toLowerCase().includes('spx.com.tr')) {
            console.log(`Scraping Primary URL for product ${product.id} (SPX Engine)`);
            primaryData = await scrapeSpx(browser, product.url);
        } else if (product.url.toLowerCase().includes('high5.com.tr')) {
            console.log(`Scraping Primary URL for product ${product.id} (High5 Engine)`);
            primaryData = await scrapeHigh5(browser, product.url);
        } else {
            primaryData = await scrapeProduct(browser, { id: product.id, url: product.url }, false);
        }
    }

    if (product.secondary_url) {
        if (/sportive\.com\.tr/i.test(product.secondary_url)) {
            console.log(`Scraping Secondary URL for product ${product.id} (Sportive Engine)`);
            secondaryData = await scrapeSportive(browser, product.secondary_url);
        } else if (product.secondary_url.toLowerCase().includes('decathlon')) {
            console.log(`Scraping Secondary URL for product ${product.id} (Decathlon Engine)`);
            secondaryData = await scrapeDecathlon(browser, product.secondary_url);
        } else if (product.secondary_url.toLowerCase().includes('korayspor')) {
            console.log(`Scraping Secondary URL for product ${product.id} (Korayspor Engine)`);
            secondaryData = await scrapeKorayspor(browser, product.secondary_url);
        } else if (product.secondary_url.toLowerCase().includes('lego.tr')) {
            console.log(`Scraping Secondary URL for product ${product.id} (LEGO.tr Engine)`);
            secondaryData = await scrapeLegoTr(browser, product.secondary_url);
        } else if (product.secondary_url.toLowerCase().includes('tenisburada.com')) {
            console.log(`Scraping Secondary URL for product ${product.id} (Tenisburada Engine)`);
            secondaryData = await scrapeTenisBurada(browser, product.secondary_url);
        } else if (product.secondary_url.toLowerCase().includes('opsarsport.com')) {
            console.log(`Scraping Secondary URL for product ${product.id} (OpsarSport Engine)`);
            secondaryData = await scrapeOpsarSport(browser, product.secondary_url);
        } else if (product.secondary_url.toLowerCase().includes('raketci.com')) {
            console.log(`Scraping Secondary URL for product ${product.id} (Raketci Engine)`);
            secondaryData = await scrapeRaketci(browser, product.secondary_url);
        } else if (product.secondary_url.toLowerCase().includes('sportinn.com.tr')) {
            console.log(`Scraping Secondary URL for product ${product.id} (Sportinn Engine)`);
            secondaryData = await scrapeSportinn(browser, product.secondary_url);
        } else if (product.secondary_url.toLowerCase().includes('asics.com.tr')) {
            console.log(`Scraping Secondary URL for product ${product.id} (Asics Engine)`);
            secondaryData = await scrapeAsics(browser, product.secondary_url);
        } else if (product.secondary_url.toLowerCase().includes('intersport.com.tr')) {
            console.log(`Scraping Secondary URL for product ${product.id} (Intersport Engine)`);
            secondaryData = await scrapeIntersport(browser, product.secondary_url);
        } else if (product.secondary_url.toLowerCase().includes('adidas.com.tr')) {
            console.log(`Scraping Secondary URL for product ${product.id} (Adidas Engine)`);
            secondaryData = await scrapeAdidas(browser, product.secondary_url);
        } else if (product.secondary_url.toLowerCase().includes('boyner.com.tr')) {
            console.log(`Scraping Secondary URL for product ${product.id} (Boyner Engine)`);
            secondaryData = await scrapeBoyner(browser, product.secondary_url);
        } else if (product.secondary_url.toLowerCase().includes('courtmax.com.tr')) {
            console.log(`Scraping Secondary URL for product ${product.id} (Courtmax Engine)`);
            secondaryData = await scrapeCourtmax(browser, product.secondary_url);
        } else if (product.secondary_url.toLowerCase().includes('spx.com.tr')) {
            console.log(`Scraping Secondary URL for product ${product.id} (SPX Engine)`);
            secondaryData = await scrapeSpx(browser, product.secondary_url);
        } else if (product.secondary_url.toLowerCase().includes('high5.com.tr')) {
            console.log(`Scraping Secondary URL for product ${product.id} (High5 Engine)`);
            secondaryData = await scrapeHigh5(browser, product.secondary_url);
        } else {
            secondaryData = await scrapeProduct(browser, { id: product.id, url: product.secondary_url }, true);
        }
    }

    const primarySuccess = primaryData.success;
    const secondarySuccess = secondaryData.success;

    if (!primarySuccess && !secondarySuccess) {
        return {
            id: product.id,
            success: false,
            error: `Primary: ${primaryData.error} | Secondary: ${secondaryData.error}`,
            lastUpdated: new Date().toISOString()
        };
    }

    let priceWinner = null;
    if (primarySuccess && secondarySuccess) {
        const price1 = getEffectivePrice(primaryData);
        const price2 = getEffectivePrice(secondaryData);
        priceWinner = (price2 > price1) ? secondaryData : primaryData;
        console.log(`  ⚖️ Comparing Prices: Primary=${price1}₺, Secondary=${price2}₺ -> Selected higher price (${Math.max(price1, price2)}₺).`);
    } else if (primarySuccess) {
        priceWinner = primaryData;
    } else {
        priceWinner = secondaryData;
    }

    const mergedStocks = {};
    const allSizes = new Set([
        ...Object.keys(primaryData.stocks || {}),
        ...Object.keys(secondaryData.stocks || {})
    ]);

    allSizes.forEach(size => {
        const stock1 = (primaryData.stocks && primaryData.stocks[size]) || 0;
        const stock2 = (secondaryData.stocks && secondaryData.stocks[size]) || 0;

        if (stock1 > 0) mergedStocks[size] = stock1;
        else if (stock2 > 0) mergedStocks[size] = stock2;
        else mergedStocks[size] = 0;
    });

    console.log(`  🤝 Merged Stocks: ${Object.keys(mergedStocks).length} total sizes processed.`);

    return {
        id: product.id,
        success: true,
        stocks: mergedStocks,
        regular_price: priceWinner.regular_price,
        offer_price: priceWinner.offer_price,
        lastUpdated: new Date().toISOString()
    };
}

function detectBrowserPath() {
    if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
        return process.env.CHROME_PATH;
    }
    const possiblePaths = [
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        (process.env.LOCALAPPDATA || '') + '\\Google\\Chrome\\Application\\chrome.exe',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser'
    ];
    for (const p of possiblePaths) {
        if (p && fs.existsSync(p)) return p;
    }
    return undefined;
}

async function main() {
    const args = getArgs();
    useProxy = args.proxy !== 'false' && !process.argv.includes('--no-proxy');
    const targetIds = args.ids ? args.ids.split(',').map(id => id.trim()) : null;
    const onlyDomain = normalizeDomainFilter(process.env.ONLY_DOMAIN);

    const files = fs.readdirSync('.').filter(fn => fn.startsWith('products_') && fn.endsWith('.json'));

    if (files.length === 0) {
        console.log('⚠️ هیچ فایلی با فرمت products_*.json یافت نشد.');
        return;
    }

    console.log(`🔌 Proxy Enabled: ${useProxy}`);
    if (onlyDomain) console.log(`🎯 Only domain: ${onlyDomain}`);

    const launchArgs = [];
    if (useProxy) {
        launchArgs.push('--proxy-server=http://45.145.20.148:3128');
    }

    const browserPath = detectBrowserPath();
    if (browserPath) {
        console.log(`🌐 مرورگر شناسایی شد: ${browserPath}`);
        process.env.CHROME_PATH = browserPath;
    }

    console.log('🚀 Launching puppeteer-real-browser...');
    const connectOptions = {
        headless: false,
        turnstile: true,
        disableXvfb: false,
        args: launchArgs
    };
    if (browserPath) {
        connectOptions.customConfig = { executablePath: browserPath };
    }

    let { browser } = await connect(connectOptions);

    // Watchdog: if the browser/proxy path stalls, every later navigation times out
    // (seen on 2026-11-30: from 06:40 UTC all requests failed with ERR_TIMED_OUT and
    // no new CONNECT reached the proxy). Relaunch the browser after a run of
    // network failures instead of failing the rest of the products.
    const NET_FAIL_RE = /ERR_TIMED_OUT|ERR_PROXY|ERR_TUNNEL|ERR_CONNECTION|Navigation timeout|ERR_NO_SUPPORTED_PROXIES|Target closed|Session closed|Protocol error/i;
    const MAX_CONSECUTIVE_NET_FAILS = 9;
    let consecutiveNetFails = 0;
    let restarts = 0;
    async function restartBrowser(reason) {
        restarts++;
        console.log(`♻️ Restarting browser (#${restarts}): ${reason}`);
        try { await browser.close(); } catch (e) {}
        await new Promise(r => setTimeout(r, 5000));
        ({ browser } = await connect(connectOptions));
        consecutiveNetFails = 0;
    }

    for (const file of files) {
        const siteName = file.replace('products_', '').replace('.json', '');
        const outputFile = `stock-data_${siteName}.json`;

        console.log('\n' + '='.repeat(60));
        console.log(`🌍 در حال اسکرپ سایت: ${siteName}`);
        console.log('='.repeat(60));

        let products = [];
        let currentData = {};

        try {
            products = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (fs.existsSync(outputFile)) {
                currentData = JSON.parse(fs.readFileSync(outputFile, 'utf8'));
            }
        } catch (error) {
            console.error(`❌ خطا در خواندن فایل‌های سایت ${siteName}:`, error);
            continue;
        }

        const selected = selectProductsForRun(products, { targetIds, onlyDomain });
        const filtering = Boolean(targetIds) || Boolean(onlyDomain);
        if (filtering && selected.length === 0) {
            if (onlyDomain) {
                console.log(`⏭️ No ${onlyDomain} products in ${file}; leaving ${outputFile} unchanged.`);
            }
            continue;
        }
        products = selected;
        if (onlyDomain) {
            console.log(`🎯 ${products.length} products match ${onlyDomain}. Other stock records stay as they are.`);
        }

        const results = { ...currentData };
        let successCount = 0;
        let failCount = 0;
        let skippedCount = 0;

        const CONCURRENCY = 3;

        for (let i = 0; i < products.length; i += CONCURRENCY) {
            const chunk = products.slice(i, i + CONCURRENCY);
            console.log(`\n⏳ پردازش همزمان محصولات ${i + 1} تا ${i + chunk.length} از ${products.length}...`);

            const chunkPromises = chunk.map(async (product) => {
                const result = await processProduct(browser, product);
                const status = applyScrapedProduct(results, product, result);
                if (status === 'success') {
                    consecutiveNetFails = 0;
                } else if (status !== 'skipped' && NET_FAIL_RE.test(String(result && result.error || ''))) {
                    consecutiveNetFails++;
                }

                if (status === 'skipped') {
                    console.log(`⏩ Skipped & Removed: ${product.id}`);
                    skippedCount++;
                } else if (status === 'success') {
                    successCount++;
                } else {
                    failCount++;
                    console.log(`⚠️ Failed: ${product.id} -> ${result.error}`);
                }
            });

            await Promise.all(chunkPromises);

            if (consecutiveNetFails >= MAX_CONSECUTIVE_NET_FAILS) {
                await restartBrowser(`${consecutiveNetFails} network failures in a row`);
            } else if (i > 0 && i % 300 === 0) {
                // Periodic restart keeps the browser's socket pool and memory fresh.
                await restartBrowser('periodic restart');
            }

            // Checkpoint so a timeout/cancel still leaves fresh data to commit.
            if (i % 60 === 0) {
                fs.writeFileSync(outputFile, JSON.stringify(results, null, 2));
            }

            await new Promise(r => setTimeout(r, 2000));
        }

        fs.writeFileSync(outputFile, JSON.stringify(results, null, 2));

        console.log(`\n✅ پایان اسکرپ سایت: ${siteName}`);
        console.log(`موفق: ${successCount} | ناموفق: ${failCount} | رد شده: ${skippedCount}`);
        console.log(`فایل ذخیره شد: ${outputFile}\n`);
    }

    await browser.close();
    console.log('🎉 تمام سایت‌ها با موفقیت پردازش شدند.');
}

if (require.main === module) {
    main().catch(error => {
        console.error('Fatal error:', error);
        process.exit(1);
    });
}

module.exports = {
    scrapeHigh5,
    scrapeSpx,
    parseSpxJson,
    extractSpxDom,
    normalizeSize,
    parseTurkishPrice,
    normalizeDomainFilter,
    productMatchesDomain,
    selectProductsForRun,
    applyScrapedProduct,
    spxSetupHint
};
