require('dotenv').config();
const express = require('express');
const axios = require('axios');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const app = express();
app.use(cors());
app.use(express.json());

// Serve index.html
app.get('/', (req, res) => {
  res.sendFile(__dirname + '/index.html');
});

const PORT = process.env.PORT || 3000;

// Initialize Supabase
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_ANON_KEY
);

// Initialize Gemini
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);

/**
 * Helper to call Gemini API
 */
async function getGeminiResponse(systemInstruction, history, userMessage) {
  const model = genAI.getGenerativeModel({
    model: 'gemini-1.5-flash',
    systemInstruction: systemInstruction,
  });

  const chat = model.startChat({
    history: history.map(msg => ({
      role: msg.role === 'user' ? 'user' : 'model',
      parts: [{ text: msg.content }],
    })),
  });

  const result = await chat.sendMessage(userMessage);
  return result.response.text();
}

/**
 * 0. POST /register
 * Register a new user with name and phone number
 */
app.post('/register', async (req, res) => {
  const { name, phone } = req.body;

  try {
    const { data, error } = await supabase
      .from('profiles')
      .insert([{ name, phone }])
      .select('id')
      .single();

    if (error) throw error;

    res.status(200).json({ user_id: data.id });
  } catch (error) {
    console.error('Registration Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

/**
 * 1. POST /create-qr
 * Call Xendit API to create ThaiQR PromptPay QR code
 */
app.post('/create-qr', async (req, res) => {
  const { amount, external_id, user_id } = req.body;
  const refId = external_id || user_id;

  try {
    const response = await axios.post(
      'https://api.xendit.co/qr_codes',
      {
        reference_id: refId, // external_id or user_id from client is used as reference_id
        type: 'DYNAMIC',
        currency: 'THB',
        amount: amount,
      },
      {
        headers: {
          'api-version': '2022-07-31',
        },
        auth: {
          username: process.env.XENDIT_SECRET_KEY,
          password: '',
        },
      }
    );

    console.log('Xendit Response:', JSON.stringify(response.data, null, 2));
    res.status(200).json(response.data);
  } catch (error) {
    console.error('Xendit Error Details:', JSON.stringify(error.response?.data, null, 2) || error.message);
    res.status(500).json({ error: error.response?.data || error.message });
  }
});

/**
 * 2. POST /webhook
 * Receive Xendit payment webhook
 */
app.post('/webhook', async (req, res) => {
  const { external_id, status } = req.body;

  // Only process if payment is completed
  if (status !== 'COMPLETED') {
    return res.status(200).send('Webhook received');
  }

  try {
    // 1. Get user profile from Supabase
    const { data: profile, error: profileError } = await supabase
      .from('profiles')
      .select('system_instruction')
      .eq('id', external_id)
      .single();

    if (profileError || !profile) throw new Error('Profile not found');

    // 2. Fetch last 3 chat messages
    const { data: history, error: historyError } = await supabase
      .from('chat_messages')
      .select('role, content')
      .eq('user_id', external_id)
      .order('created_at', { ascending: false })
      .limit(3);

    if (historyError) throw historyError;

    // 3. Call Gemini API
    const systemInstruction = profile.system_instruction || 'You are a helpful assistant.';
    const aiResponse = await getGeminiResponse(
      systemInstruction,
      history.reverse(),
      'Payment confirmed. How can I help you now?'
    );

    // 4. Save AI response to chat_messages
    const { error: insertError } = await supabase
      .from('chat_messages')
      .insert([
        { user_id: external_id, role: 'model', content: aiResponse }
      ]);

    if (insertError) throw insertError;

    res.status(200).send('Webhook processed successfully');
  } catch (error) {
    console.error('Webhook Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

/**
 * 3. POST /chat
 * Receive message and user_id, handle chat interaction
 */
app.post('/chat', async (req, res) => {
  const { message, user_id } = req.body;

  try {
    // 1. Get user profile for systemInstruction
    const { data: profile } = await supabase
      .from('profiles')
      .select('preferences')
      .eq('id', user_id)
      .single();

    const systemInstruction = profile?.preferences || 'You are a helpful assistant.';

    // 2. Fetch last 3 chat messages
    const { data: history, error: historyError } = await supabase
      .from('chat_messages')
      .select('role, content')
      .eq('user_id', user_id)
      .order('created_at', { ascending: false })
      .limit(3);

    if (historyError) throw historyError;

    // 3. Call Gemini API
    const aiResponse = await getGeminiResponse(
      systemInstruction,
      history.reverse(),
      message
    );

    // 4. Save both user message and AI response
    const { error: insertError } = await supabase
      .from('chat_messages')
      .insert([
        { user_id: user_id, role: 'user', content: message },
        { user_id: user_id, role: 'model', content: aiResponse }
      ]);

    if (insertError) throw insertError;

    res.status(200).json({ response: aiResponse });
  } catch (error) {
    console.error('Chat Error:', error.message);
    res.status(500).json({ error: error.message });
  }
});

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});
