# Mawsem WhatsApp QR Service

This service is the persistent WhatsApp QR backend used by Mawsem.

Netlify Functions verify the logged-in shop and call this service with a signed server-to-server request. The browser never receives WhatsApp session files or secrets.

## Deploy

1. Upload this folder to a persistent Node host such as Render, Railway, Fly.io, or a VPS.
2. Install dependencies:

```bash
npm install
```

3. Set environment variables:

```text
PORT=8787
MAWSEM_WHATSAPP_QR_SERVICE_SECRET=the-same-long-secret-used-in-netlify
MAWSEM_WHATSAPP_SESSION_DIR=./sessions
```

4. Start:

```bash
npm start
```

5. Add these variables in Netlify:

```text
MAWSEM_WHATSAPP_QR_SERVICE_URL=https://your-service-domain
MAWSEM_WHATSAPP_QR_SERVICE_SECRET=the-same-long-secret-used-in-the-service
```

## Required endpoints

The service exposes:

```text
GET  /health
POST /sessions/start
POST /sessions/status
POST /sessions/disconnect
POST /messages/send
```

All POST requests must be signed by the Netlify gateway using:

```text
X-Mawsem-Timestamp
X-Mawsem-Shop
X-Mawsem-Signature
```

Signature format:

```text
hmac_sha256(secret, `${timestamp}.${shop_id}.${raw_body}`)
```

## Important

WhatsApp QR/Web automation is not the official Meta WhatsApp Business Platform. Keep the Legacy Meta WhatsApp path available as a fallback.
