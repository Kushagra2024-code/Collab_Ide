const DEFAULT_GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.6-flash';
const DEFAULT_OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';
const DEFAULT_OPENAI_BASE_URL = (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
const AI_TIMEOUT_MS = 15_000;

export function getAiProvider() {
  if (process.env.GEMINI_API_KEY) {
    return { provider: 'gemini', model: DEFAULT_GEMINI_MODEL };
  }
  if (process.env.OPENAI_API_KEY) {
    return { provider: 'openai', model: DEFAULT_OPENAI_MODEL };
  }
  return null;
}

export async function generateCompletion({ systemPrompt, userPrompt }) {
  const config = getAiProvider();
  if (!config) {
    const err = new Error('AI assistant is not configured. Set GEMINI_API_KEY or OPENAI_API_KEY on the server.');
    err.status = 503;
    throw err;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);

  try {
    if (config.provider === 'gemini') {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:generateContent`;
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': process.env.GEMINI_API_KEY
        },
        body: JSON.stringify({
          systemInstruction: systemPrompt ? { parts: [{ text: systemPrompt }] } : undefined,
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig: {
            maxOutputTokens: 2048
          }
        }),
        signal: controller.signal
      });

      if (!response.ok) {
        const errBody = await response.text().catch(() => '');
        const err = new Error(`AI provider error (${response.status}): ${errBody.slice(0, 200)}`);
        err.status = 502;
        throw err;
      }

      const data = await response.json();
      const text = data?.candidates?.[0]?.content?.parts
        ?.map((part) => part.text || '')
        .join('')
        .trim();

      if (!text) {
        const err = new Error('AI provider returned an empty response.');
        err.status = 502;
        throw err;
      }
      return text;
    }

    // OpenAI-compatible provider
    const response = await fetch(`${DEFAULT_OPENAI_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.OPENAI_API_KEY}`
      },
      body: JSON.stringify({
        model: config.model,
        messages: [
          ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
          { role: 'user', content: userPrompt }
        ],
        max_tokens: 2048
      }),
      signal: controller.signal
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      const err = new Error(`AI provider error (${response.status}): ${errBody.slice(0, 200)}`);
      err.status = 502;
      throw err;
    }

    const data = await response.json();
    const text = data?.choices?.[0]?.message?.content?.trim();
    if (!text) {
      const err = new Error('AI provider returned an empty response.');
      err.status = 502;
      throw err;
    }
    return text;
  } catch (err) {
    if (err.name === 'AbortError') {
      const timeoutErr = new Error('AI provider request timed out.');
      timeoutErr.status = 504;
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}
