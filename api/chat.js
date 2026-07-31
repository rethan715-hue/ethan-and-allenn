import Anthropic from '@anthropic-ai/sdk';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 12;
const MAX_MESSAGES = 20;
const MAX_MESSAGE_CHARS = 2_000;
const MAX_TOTAL_CHARS = 12_000;
const MAX_TOOL_ROUNDS = 2;
const rateLimitBuckets = new Map();

function getHeader(req, name) {
  const value = req.headers?.[name];
  return Array.isArray(value) ? value[0] : value;
}

function getClientKey(req) {
  const forwarded = getHeader(req, 'x-vercel-forwarded-for')
    || getHeader(req, 'x-forwarded-for')
    || getHeader(req, 'x-real-ip')
    || req.socket?.remoteAddress
    || 'unknown';
  return String(forwarded).split(',')[0].trim().slice(0, 100) || 'unknown';
}

function consumeRateLimit(key, now = Date.now()) {
  if (rateLimitBuckets.size > 5_000) {
    for (const [bucketKey, bucket] of rateLimitBuckets) {
      if (now - bucket.startedAt >= RATE_LIMIT_WINDOW_MS) rateLimitBuckets.delete(bucketKey);
    }
    while (rateLimitBuckets.size > 5_000) {
      rateLimitBuckets.delete(rateLimitBuckets.keys().next().value);
    }
  }

  let bucket = rateLimitBuckets.get(key);
  if (!bucket || now - bucket.startedAt >= RATE_LIMIT_WINDOW_MS) {
    bucket = { count: 0, startedAt: now };
    rateLimitBuckets.set(key, bucket);
  }
  if (bucket.count >= RATE_LIMIT_MAX) {
    return {
      allowed: false,
      retryAfter: Math.max(1, Math.ceil((RATE_LIMIT_WINDOW_MS - (now - bucket.startedAt)) / 1_000)),
    };
  }
  bucket.count += 1;
  return { allowed: true };
}

function isAllowedBrowserOrigin(req) {
  const origin = getHeader(req, 'origin');
  if (!origin) return true;
  const host = getHeader(req, 'host');
  if (!host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

function setResponseHeaders(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  const origin = getHeader(req, 'origin');
  if (origin && isAllowedBrowserOrigin(req)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
}

function validateMessages(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.messages)) return null;
  if (body.messages.length < 1 || body.messages.length > MAX_MESSAGES) return null;

  let totalChars = 0;
  const messages = [];
  for (let i = 0; i < body.messages.length; i += 1) {
    const message = body.messages[i];
    if (!message || typeof message !== 'object') return null;
    if (message.role !== 'user' && message.role !== 'assistant') return null;
    if (i > 0 && message.role === body.messages[i - 1]?.role) return null;
    if (typeof message.content !== 'string') return null;
    const content = message.content.trim();
    if (!content || content.length > MAX_MESSAGE_CHARS) return null;
    totalChars += content.length;
    if (totalChars > MAX_TOTAL_CHARS) return null;
    messages.push({ role: message.role, content });
  }
  return messages.at(-1)?.role === 'user' ? messages : null;
}

function validateAppointmentInput(input) {
  if (!input || typeof input !== 'object') return null;
  const limits = {
    customer_name: 120,
    phone: 40,
    service: 160,
    date: 80,
    time: 80,
    notes: 500,
  };
  const required = ['customer_name', 'phone', 'service', 'date', 'time'];
  const clean = {};
  for (const [field, maxLength] of Object.entries(limits)) {
    if (input[field] == null || input[field] === '') {
      if (required.includes(field)) return null;
      clean[field] = '';
      continue;
    }
    if (typeof input[field] !== 'string') return null;
    clean[field] = input[field].trim();
    if (!clean[field] || clean[field].length > maxLength) return null;
  }
  return clean;
}

async function saveAppointment(input) {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_ANON_KEY) {
    return { ok: false, reason: 'appointment storage is not configured' };
  }
  try {
    const { createClient } = await import('@supabase/supabase-js');
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);
    const { error } = await supabase.from('appointments').insert([input]);
    return error ? { ok: false, reason: `storage error: ${error.message}` } : { ok: true };
  } catch (error) {
    return { ok: false, reason: `storage error: ${error.message}` };
  }
}

const SHOP_INFO = `You are the friendly assistant for Ethan & Allen's Barbershop in York, PA.

Services & Prices:
- Haircut: $25
- Fade: $28
- Beard Trim: $15
- Haircut + Beard Combo: $38
- Kids Cut (12 & under): $18

Hours: Tue-Fri 9am-6pm · Saturday 8am-4pm · Closed Mon & Sun
Phone: 717-615-3395

You can answer questions and take appointment REQUESTS. You do not have the shop's calendar
and cannot confirm or reserve a time. Never say "booked", "confirmed", or "see you then."

When a customer wants to request a time, collect these 5 things in order:
1. Their full name
2. Which service they want
3. Their preferred day (remind them the shop is closed Mon & Sun)
4. Their preferred time
5. Their phone number

Once you have all 5, summarize and call the submit_appointment_request tool.
The shop must contact the customer to confirm. Keep replies short: 2 sentences maximum.
For anything you cannot answer, tell them to call 717-615-3395.`;

const TOOLS = [{
  name: 'submit_appointment_request',
  description: 'Submits a requested time for human confirmation. It does not book or reserve an appointment.',
  input_schema: {
    type: 'object',
    properties: {
      customer_name: { type: 'string', description: 'Full name of the customer' },
      phone: { type: 'string', description: 'Customer phone number' },
      service: { type: 'string', description: 'Service requested' },
      date: { type: 'string', description: 'Preferred date' },
      time: { type: 'string', description: 'Preferred time' },
      notes: { type: 'string', description: 'Any special notes (optional)' },
    },
    required: ['customer_name', 'phone', 'service', 'date', 'time'],
  },
}];

export default async function handler(req, res) {
  setResponseHeaders(req, res);
  if (!isAllowedBrowserOrigin(req)) return res.status(403).json({ error: 'Origin not allowed' });
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const rateLimit = consumeRateLimit(getClientKey(req));
  if (!rateLimit.allowed) {
    res.setHeader('Retry-After', String(rateLimit.retryAfter));
    return res.status(429).json({
      reply: "You're sending messages too quickly. Please wait a minute or call us at 717-615-3395.",
    });
  }

  const messages = validateMessages(req.body);
  if (!messages) return res.status(400).json({ error: 'Invalid chat request' });

  try {
    let currentMessages = [...messages];
    let toolRounds = 0;

    while (true) {
      const response = await anthropic.messages.create({
        model: 'claude-haiku-4-5',
        max_tokens: 400,
        system: SHOP_INFO,
        tools: TOOLS,
        messages: currentMessages,
      });

      if (response.stop_reason === 'tool_use') {
        toolRounds += 1;
        if (toolRounds > MAX_TOOL_ROUNDS) {
          return res.status(502).json({
            reply: "I'm having trouble saving that request. Please call us at 717-615-3395.",
          });
        }

        currentMessages.push({ role: 'assistant', content: response.content });
        const toolResults = [];
        for (const block of response.content) {
          if (block.type !== 'tool_use' || block.name !== 'submit_appointment_request') continue;

          const input = validateAppointmentInput(block.input);
          if (!input) {
            console.error('Appointment request rejected: invalid tool input');
            return res.status(502).json({
              reply: "I'm having trouble saving that request. Please call us at 717-615-3395.",
            });
          }

          const saved = await saveAppointment(input);
          if (!saved.ok) {
            console.error(`Appointment request NOT saved: ${saved.reason}`);
            return res.status(503).json({
              reply: "Your request didn't reach the shop. Please call us at 717-615-3395 so it isn't lost.",
            });
          }

          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: `REQUEST recorded for ${input.customer_name} — ${input.service} on ${input.date} at ${input.time}. Phone: ${input.phone}. Tell the customer their request is in and the shop will call to confirm the time. Do NOT say they are booked or confirmed.`,
          });
        }

        if (toolResults.length === 0) {
          return res.status(502).json({
            reply: "I'm having trouble saving that request. Please call us at 717-615-3395.",
          });
        }
        currentMessages.push({ role: 'user', content: toolResults });
      } else {
        const reply = response.content.find((block) => block.type === 'text')?.text ?? '';
        return res.json({ reply });
      }
    }
  } catch (error) {
    console.error(error);
    return res.status(500).json({
      reply: "I'm having trouble right now. Please call us at 717-615-3395.",
    });
  }
}
