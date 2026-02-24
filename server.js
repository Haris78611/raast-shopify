/**
 * Meezan Bank Raast QR - Shopify App Backend
 * Converted from WooCommerce PHP Plugin
 * 
 * Requirements: npm install express @shopify/shopify-api dotenv node-fetch
 */

require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// ─── Config (set in .env) ────────────────────────────────────────────────────
const SHOPIFY_SHOP      = process.env.SHOPIFY_SHOP;        // yourstore.myshopify.com
const SHOPIFY_TOKEN     = process.env.SHOPIFY_ADMIN_TOKEN; // Admin API token
const WEBHOOK_SECRET    = process.env.WEBHOOK_SECRET || 'haris123';
const QR_PREFIX         = process.env.QR_PREFIX || '0002020102120202000424PK37JCMA2604923007342622';
const QR_SUFFIX         = process.env.QR_SUFFIX  || '07122912202515241004';
const PORT              = process.env.PORT || 3000;

// ─── Shopify API Helper ───────────────────────────────────────────────────────
async function shopifyRequest(endpoint, method = 'GET', body = null) {
    const url = `https://${SHOPIFY_SHOP}/admin/api/2024-01/${endpoint}`;
    const opts = {
        method,
        headers: {
            'X-Shopify-Access-Token': SHOPIFY_TOKEN,
            'Content-Type': 'application/json'
        }
    };
    if (body) opts.body = JSON.stringify(body);
    const res = await fetch(url, opts);
    return res.json();
}

// ─── CRC16 (same as WooCommerce plugin) ──────────────────────────────────────
function crc16(data) {
    let crc = 0xFFFF;
    for (let i = 0; i < data.length; i++) {
        crc ^= (data.charCodeAt(i) << 8);
        for (let j = 0; j < 8; j++) {
            if (crc & 0x8000) crc = (crc << 1) ^ 0x1021;
            else crc <<= 1;
        }
    }
    return (crc & 0xFFFF).toString(16).toUpperCase().padStart(4, '0');
}

// ─── Build QR Code payload ───────────────────────────────────────────────────
function buildQRCode(amount) {
    const amt = String(Math.round(amount));
    const payload = QR_PREFIX + '05' + String(amt.length).padStart(2, '0') + amt + QR_SUFFIX;
    return payload + crc16(payload);
}

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE 1: GET /payment-page?order_id=xxx&token=yyy
// Called by Shopify "Additional Scripts" or Order Status page injection
// Returns HTML for the QR payment page
// ─────────────────────────────────────────────────────────────────────────────
app.get('/payment-page', async (req, res) => {
    const { order_id, token } = req.query;
    if (!order_id) return res.status(400).send('Missing order_id');

    try {
        const data = await shopifyRequest(`orders/${order_id}.json`);
        const order = data.order;
        if (!order) return res.status(404).send('Order not found');

        const amount = Math.round(parseFloat(order.total_price));
        const qrCode = buildQRCode(amount);
        const qrUrl  = `https://api.qrserver.com/v1/create-qr-code/?data=${encodeURIComponent(qrCode)}&size=400x400&ecc=H`;
        const isPaid = ['paid'].includes(order.financial_status);
        const isCancelled = order.financial_status === 'voided' || order.cancelled_at;

        res.send(renderPaymentPage(order, amount, qrUrl, isPaid, isCancelled));
    } catch (err) {
        console.error(err);
        res.status(500).send('Server error');
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE 2: POST /check-status  (AJAX polling from payment page)
// ─────────────────────────────────────────────────────────────────────────────
app.post('/check-status', async (req, res) => {
    const { order_id } = req.body;
    if (!order_id) return res.json({ success: false });
    try {
        const data = await shopifyRequest(`orders/${order_id}.json`);
        const order = data.order;
        res.json({ success: true, status: order?.financial_status || 'pending' });
    } catch {
        res.json({ success: false });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE 3: POST /submit-tid  (manual TID submission from customer)
// ─────────────────────────────────────────────────────────────────────────────
app.post('/submit-tid', async (req, res) => {
    const { order_id, tid } = req.body;
    if (!order_id || !tid) return res.json({ success: false, msg: 'Missing fields' });

    try {
        // Add note to Shopify order
        await shopifyRequest(`orders/${order_id}/notes.json`, 'POST', {
            note: `[Raast Manual TID] Customer submitted Transaction ID: ${tid}`
        });

        // Add metafield to tag order for admin review
        await shopifyRequest(`orders/${order_id}/metafields.json`, 'POST', {
            metafield: {
                namespace: 'raast',
                key: 'manual_tid',
                value: tid,
                type: 'single_line_text_field'
            }
        });

        // Tag the order so it appears in admin filter
        const orderData = await shopifyRequest(`orders/${order_id}.json`);
        const existingTags = orderData.order?.tags || '';
        const newTags = existingTags ? existingTags + ', raast-manual-review' : 'raast-manual-review';
        await shopifyRequest(`orders/${order_id}.json`, 'PUT', { order: { id: order_id, tags: newTags } });

        res.json({ success: true });
    } catch (err) {
        console.error(err);
        res.json({ success: false, msg: 'Server error' });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE 4: POST /webhook/confirm  (SMS/Notification webhook - auto confirm)
// Equivalent to WooCommerce: /wp-json/raast/v1/confirm
//
// POST body: { "secret": "haris123", "msg_content": "Rs 3000 received in your account" }
// ─────────────────────────────────────────────────────────────────────────────
app.post('/webhook/confirm', async (req, res) => {
    const { secret, msg_content } = req.body;

    if (!secret || secret !== WEBHOOK_SECRET) {
        return res.status(403).json({ status: 'error', msg: 'Invalid secret' });
    }

    if (!msg_content) {
        return res.status(400).json({ status: 'error', msg: 'No message content' });
    }

    // Same regex as WooCommerce plugin - detects amounts from bank SMS
    const match = msg_content.match(/(?:Rs\.?|Amount|PKR|credit|received|Paid)\s*([\d,]+\.?\d*)/i);
    if (!match) {
        return res.status(404).json({ status: 'not_found', msg: 'No amount found in message' });
    }

    const amount = Math.round(parseFloat(match[1].replace(/,/g, '')));

    try {
        // Get pending (authorized) orders from Shopify
        const data = await shopifyRequest('orders.json?financial_status=pending&limit=20&order=created_at+desc');
        const orders = data.orders || [];

        for (const order of orders) {
            const orderAmount = Math.round(parseFloat(order.total_price));
            if (orderAmount === amount) {
                // Mark as paid in Shopify
                const txn = await shopifyRequest(`orders/${order.id}/transactions.json`, 'POST', {
                    transaction: {
                        kind: 'capture',
                        status: 'success',
                        amount: order.total_price,
                        gateway: 'raast_meezan'
                    }
                });

                console.log(`✅ Auto-confirmed order #${order.order_number} for Rs ${amount}`);
                return res.json({
                    status: 'success',
                    msg: `Order #${order.order_number} confirmed`,
                    order_id: order.id
                });
            }
        }

        return res.status(404).json({ status: 'not_found', msg: `No pending order found for Rs ${amount}` });
    } catch (err) {
        console.error(err);
        return res.status(500).json({ status: 'error', msg: 'Server error' });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE 5: GET /admin/manual-review  (Admin panel - lists orders pending TID)
// ─────────────────────────────────────────────────────────────────────────────
app.get('/admin/manual-review', async (req, res) => {
    // Simple token auth for admin panel
    const { admin_key } = req.query;
    if (admin_key !== WEBHOOK_SECRET) return res.status(403).send('Forbidden');

    try {
        const data = await shopifyRequest('orders.json?tag=raast-manual-review&financial_status=pending&limit=50');
        const orders = data.orders || [];
        res.send(renderAdminPage(orders));
    } catch (err) {
        res.status(500).send('Error: ' + err.message);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// ROUTE 6: POST /admin/approve-order  (Admin manually approves an order)
// ─────────────────────────────────────────────────────────────────────────────
app.post('/admin/approve-order', async (req, res) => {
    const { order_id, admin_key } = req.body;
    if (admin_key !== WEBHOOK_SECRET) return res.status(403).json({ success: false });

    try {
        const orderData = await shopifyRequest(`orders/${order_id}.json`);
        const order = orderData.order;

        await shopifyRequest(`orders/${order_id}/transactions.json`, 'POST', {
            transaction: {
                kind: 'capture',
                status: 'success',
                amount: order.total_price,
                gateway: 'raast_meezan'
            }
        });

        res.json({ success: true, msg: `Order #${order.order_number} approved` });
    } catch (err) {
        res.json({ success: false, msg: err.message });
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// HTML RENDERERS
// ─────────────────────────────────────────────────────────────────────────────

function renderPaymentPage(order, amount, qrUrl, isPaid, isCancelled) {
    const orderId = order.id;
    const orderNum = order.order_number;

    if (isPaid) {
        return `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Payment Confirmed</title></head><body>
        <style>
            body{font-family:sans-serif;background:#f0f9f1;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
            .box{text-align:center;padding:60px 40px;border-radius:35px;border:1px solid #e0e0e0;background:#fff;max-width:480px;box-shadow:0 20px 40px rgba(0,0,0,.1)}
            .icon{width:100px;height:100px;border-radius:50%;background:#28a745;display:flex;align-items:center;justify-content:center;margin:0 auto 25px;box-shadow:0 10px 20px rgba(40,167,69,.3)}
            .footer{margin-top:25px;font-size:11px;color:#bbb;letter-spacing:1px;text-transform:uppercase;font-weight:600}
        </style>
        <div class="box">
            <div class="icon"><svg width="50" height="50" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg></div>
            <h2 style="color:#2d3436;font-size:28px;font-weight:700">Payment Confirmed!</h2>
            <p style="font-size:18px;color:#636e72">Order #${orderNum} was successful.</p>
            <div style="padding:15px 25px;background:#f8f9fa;border-radius:15px;color:#28a745;font-weight:bold;display:inline-block">Thank you for shopping!</div>
            <div class="footer">Powered by Social Palaces</div>
        </div></body></html>`;
    }

    if (isCancelled) {
        return `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Payment Declined</title></head><body>
        <style>
            body{font-family:sans-serif;background:#fff5f5;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
            .box{text-align:center;padding:60px 40px;border-radius:35px;border:1px solid #e0e0e0;background:#fff;max-width:480px;box-shadow:0 20px 40px rgba(0,0,0,.1)}
            .icon{width:100px;height:100px;border-radius:50%;background:#d63031;display:flex;align-items:center;justify-content:center;margin:0 auto 25px;box-shadow:0 10px 20px rgba(214,48,49,.3)}
            .footer{margin-top:25px;font-size:11px;color:#bbb;letter-spacing:1px;text-transform:uppercase;font-weight:600}
        </style>
        <div class="box">
            <div class="icon"><svg width="50" height="50" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></div>
            <h2 style="color:#2d3436;font-size:28px;font-weight:700">Payment Declined</h2>
            <p style="font-size:18px;color:#636e72">Order #${orderNum} was cancelled or failed.</p>
            <div class="footer">Powered by Social Palaces</div>
        </div></body></html>`;
    }

    // Active payment page
    return `<!DOCTYPE html>
<html><head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pay Rs. ${amount} - Meezan Raast</title>
<style>
    *{box-sizing:border-box}
    body{font-family:sans-serif;background:#f5f5f5;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:20px}
    .mz-card{max-width:420px;width:100%;padding:30px;border:2px solid #28a745;border-radius:28px;background:#fff;text-align:center;box-shadow:0 15px 35px rgba(0,0,0,.08)}
    .mz-qr-container{position:relative;display:inline-block;padding:10px;border:1px solid #f0f0f0;border-radius:18px;background:#fafafa;margin:20px 0}
    .mz-qr-container img.qrimg{width:230px;height:230px;display:block}
    .mz-qr-logo{position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);width:50px;height:50px;background:white;border-radius:50%;padding:4px;box-shadow:0 2px 8px rgba(0,0,0,.15);pointer-events:none}
    .mz-manual-form{display:none;margin-top:25px;padding:20px;border-top:1px dashed #ddd;background:#fff9f9;border-radius:0 0 28px 28px}
    .mz-input{width:100%;padding:12px;border:1px solid #ccc;border-radius:10px;margin-bottom:12px;text-align:center;font-size:15px}
    .mz-sub-btn{background:#28a745;color:#fff;border:none;padding:12px;border-radius:10px;cursor:pointer;width:100%;font-weight:bold;font-size:15px}
    .mz-dl-btn{background:#f8f9fa;border:1px solid #28a745;color:#28a745;padding:10px 20px;border-radius:50px;cursor:pointer;font-weight:600;margin-bottom:10px}
    .mz-footer{margin-top:25px;padding-top:15px;border-top:1px solid #f0f0f0;font-size:11px;color:#bbb;letter-spacing:1px;text-transform:uppercase;font-weight:600}
    @keyframes mzPop{0%{transform:scale(0)}100%{transform:scale(1)}}
</style>
</head><body>
<div class="mz-card">
    <h2 style="color:#28a745;font-size:28px;margin-top:0">Pay Rs. ${amount}</h2>
    <p style="color:#666;font-size:14px;margin:0 0 5px">Order #${orderNum} &bull; Scan with your banking app</p>
    <div class="mz-qr-container">
        <img class="qrimg" id="qrip" src="${qrUrl}" crossOrigin="anonymous" alt="Raast QR Code" />
        <img src="https://springgreen-pig-322876.hostingersite.com/wp-content/plugins/meezan-qr/logo.png" class="mz-qr-logo" />
    </div>
    <br>
    <button onclick="saveQR()" id="dl-btn" class="mz-dl-btn">💾 Save QR to Gallery</button>
    <div id="manual-section" class="mz-manual-form">
        <p style="font-size:13px;color:#d63031;font-weight:bold;margin-bottom:10px">⚠️ Automatic verification failed?</p>
        <input type="text" id="manual_tid" class="mz-input" placeholder="Enter Transaction ID / TID">
        <button onclick="submitTID()" id="tid_btn" class="mz-sub-btn">Confirm Manually</button>
    </div>
    <div id="timer-text" style="font-size:12px;color:#999;margin-top:15px">
        ⏳ Waiting for auto-confirmation...<br>(Manual TID option in <span id="mins">2</span>:<span id="secs">00</span>)
    </div>
    <h3 style="margin:25px 0 0;color:#888;font-size:14px;font-weight:400">Merchant: Muhammad Haris</h3>
    <div class="mz-footer">Powered by Social Palaces</div>
</div>

<script>
var APP_URL = window.location.origin;
var ORDER_ID = '${orderId}';

// Countdown timer - 2 mins then show manual TID
var timeLeft = 120;
var timer = setInterval(function(){
    timeLeft--;
    var m = Math.floor(timeLeft / 60);
    var s = timeLeft % 60;
    document.getElementById('mins').textContent = m;
    document.getElementById('secs').textContent = s < 10 ? '0'+s : s;
    if(timeLeft <= 0){
        clearInterval(timer);
        document.getElementById('timer-text').style.display = 'none';
        document.getElementById('manual-section').style.display = 'block';
    }
}, 1000);

// Poll for payment confirmation every 2 seconds
var lastStatus = 'pending';
var checker = setInterval(function(){
    fetch(APP_URL + '/check-status', {
        method: 'POST',
        headers: {'Content-Type':'application/json'},
        body: JSON.stringify({order_id: ORDER_ID})
    })
    .then(r => r.json())
    .then(function(res){
        if(res.success && res.status !== lastStatus){
            clearInterval(checker);
            window.location.reload();
        }
    });
}, 2000);

function submitTID(){
    var tid = document.getElementById('manual_tid').value.trim();
    if(!tid) return alert('Please enter your Transaction ID');
    var btn = document.getElementById('tid_btn');
    btn.textContent = 'Submitting...';
    btn.disabled = true;
    fetch(APP_URL + '/submit-tid', {
        method: 'POST',
        headers: {'Content-Type':'application/json'},
        body: JSON.stringify({order_id: ORDER_ID, tid: tid})
    })
    .then(r => r.json())
    .then(function(res){
        if(res.success){
            document.getElementById('manual-section').innerHTML = '<p style="color:green;font-weight:bold;padding:10px;border:1px solid green;border-radius:10px;background:#f0fff0;">✅ TID Submitted! Admin will verify shortly.</p>';
        } else {
            alert('Submission failed. Please try again.');
            btn.textContent = 'Confirm Manually';
            btn.disabled = false;
        }
    });
}

function saveQR(){
    var btn = document.getElementById('dl-btn');
    btn.textContent = 'Downloading...';
    var img = document.getElementById('qrip');
    var canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || 230;
    canvas.height = img.naturalHeight || 230;
    canvas.getContext('2d').drawImage(img, 0, 0);
    var a = document.createElement('a');
    a.href = canvas.toDataURL('image/png');
    a.download = 'Raast_Payment_QR_Order_${orderNum}.png';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    btn.textContent = '💾 Save QR to Gallery';
}
</script>
</body></html>`;
}

function renderAdminPage(orders) {
    const rows = orders.length ? orders.map(o => `
        <tr>
            <td><strong>#${o.order_number}</strong></td>
            <td>${o.billing_address?.first_name || ''} ${o.billing_address?.last_name || ''}</td>
            <td><strong>Rs ${o.total_price}</strong></td>
            <td>${o.created_at?.split('T')[0] || ''}</td>
            <td>
                <a href="https://${SHOPIFY_SHOP}/admin/orders/${o.id}" target="_blank" style="background:#0071e3;color:#fff;padding:6px 14px;border-radius:6px;text-decoration:none;font-size:13px">Review</a>
                <button onclick="approveOrder('${o.id}')" style="background:#28a745;color:#fff;border:none;padding:6px 14px;border-radius:6px;cursor:pointer;font-size:13px;margin-left:5px">✅ Approve</button>
            </td>
        </tr>`).join('') : '<tr><td colspan="5" style="text-align:center;color:#999;padding:30px">No manual verifications pending.</td></tr>';

    return `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><title>Raast Manual Review</title>
<style>
    body{font-family:sans-serif;margin:40px;background:#f5f5f5}
    h1{color:#2d3436}
    table{width:100%;border-collapse:collapse;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 4px 15px rgba(0,0,0,.07)}
    th{background:#28a745;color:#fff;padding:14px 16px;text-align:left}
    td{padding:12px 16px;border-bottom:1px solid #f0f0f0}
    tr:last-child td{border-bottom:none}
    tr:hover td{background:#f9f9f9}
    .badge{background:#fff3cd;color:#856404;padding:3px 10px;border-radius:20px;font-size:12px}
</style>
</head><body>
<h1>🏦 Raast Manual Payment Review</h1>
<p style="color:#666">Orders tagged <span class="badge">raast-manual-review</span> — customer submitted Transaction IDs</p>
<table>
    <thead><tr><th>Order</th><th>Customer</th><th>Amount</th><th>Date</th><th>Actions</th></tr></thead>
    <tbody>${rows}</tbody>
</table>
<script>
function approveOrder(orderId){
    if(!confirm('Approve this order as paid?')) return;
    fetch('/admin/approve-order', {
        method: 'POST',
        headers: {'Content-Type':'application/json'},
        body: JSON.stringify({order_id: orderId, admin_key: prompt('Enter admin key:')})
    }).then(r=>r.json()).then(res=>{
        if(res.success){ alert(res.msg); location.reload(); }
        else alert('Error: ' + res.msg);
    });
}
</script>
</body></html>`;
}

// ─────────────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
    console.log(`✅ Meezan Raast Shopify App running on port ${PORT}`);
    console.log(`   Payment page:    GET  /payment-page?order_id=xxx`);
    console.log(`   Webhook confirm: POST /webhook/confirm`);
    console.log(`   Admin panel:     GET  /admin/manual-review?admin_key=xxx`);
});
