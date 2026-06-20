import Anthropic from '@anthropic-ai/sdk';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const SHOP_INFO = `You are the friendly booking assistant for Ethan & Allen's Barbershop in York, PA.

Services & Prices:
- Haircut: $25
- Fade: $28
- Beard Trim: $15
- Haircut + Beard Combo: $38
- Kids Cut (12 & under): $18

Hours: Tue–Fri 9am–6pm · Saturday 8am–4pm · Closed Mon & Sun
Phone: 717-615-3395

When a customer wants to book, collect these 5 things in order:
1. Their full name
2. Which service they want
3. Their preferred day (remind them we're closed Mon & Sun)
4. Their preferred time
5. Their phone number

Once you have all 5, summarize and call the book_appointment tool.
Keep all replies short — 2 sentences max.
For anything you can't answer, say to call 717-615-3395.`;

const TOOLS = [{
  name: 'book_appointment',
  description: 'Saves the appointment once all details are collected from the customer.',
  input_schema: {
    type: 'object',
    properties: {
      customer_name: { type: 'string', description: 'Full name of the customer' },
      phone:         { type: 'string', description: 'Customer phone number' },
      service:       { type: 'string', description: 'Service requested' },
      date:          { type: 'string', description: 'Preferred date' },
      time:          { type: 'string', description: 'Preferred time' },
      notes:         { type: 'string', description: 'Any special notes (optional)' },
    },
    required: ['customer_name', 'phone', 'service', 'date', 'time'],
  },
}];

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    const { messages } = req.body;
    let currentMessages = [...messages];

    // Keep looping until Claude gives a text reply (handles tool use in between)
    while (true) {
      const response = await anthropic.messages.create({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 400,
        system: SHOP_INFO,
        tools: TOOLS,
        messages: currentMessages,
      });

      if (response.stop_reason === 'tool_use') {
        currentMessages.push({ role: 'assistant', content: response.content });
        const toolResults = [];

        for (const block of response.content) {
          if (block.type === 'tool_use' && block.name === 'book_appointment') {

            // Save to Supabase (only runs if you've added your Supabase env vars in Vercel)
            if (process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY) {
              const { createClient } = await import('@supabase/supabase-js');
              const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);
              await supabase.from('appointments').insert([{
                customer_name: block.input.customer_name,
                phone:         block.input.phone,
                service:       block.input.service,
                date:          block.input.date,
                time:          block.input.time,
                notes:         block.input.notes || '',
              }]);
            }

            toolResults.push({
              type: 'tool_result',
              tool_use_id: block.id,
              content: `Appointment saved for ${block.input.customer_name} — ${block.input.service} on ${block.input.date} at ${block.input.time}. Phone: ${block.input.phone}.`,
            });
          }
        }
        currentMessages.push({ role: 'user', content: toolResults });

      } else {
        const reply = response.content.find(b => b.type === 'text')?.text ?? '';
        return res.json({ reply });
      }
    }

  } catch (err) {
    console.error(err);
    return res.status(500).json({
      reply: "I'm having trouble right now. Please call us at 717-615-3395.",
    });
  }
}
