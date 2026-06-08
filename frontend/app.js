const API_URL = window.SPEAKEASY_API_URL || '';

const PERSONAS = {
  greenspan: { name: 'Alan Greenspan', icon: '🏛️', loading: 'The Fed is deliberating...' },
  trump:     { name: 'Donald Trump',   icon: '🦅', loading: 'Tremendous processing underway...' },
  kamala:    { name: 'Kamala Harris',  icon: '⭐', loading: 'Unburdened by loading...' },
  boris:     { name: 'Boris Johnson',  icon: '🎩', loading: 'Cracking on with it, pip pip...' },
  unhinged:  { name: 'Grok Unhinged',  icon: '🔥', loading: 'BRAAAAIN.EXE IS OVERCLOCKING... 🔥' },
  custom:    { name: 'Custom Persona', icon: '✏️', loading: 'Channeling the persona...' },
};

const FOOTER_QUOTES = [
  { text: '"I know you think you understand what you thought I said but I\'m not sure you realize that what you heard is not what I meant."', by: '— Alan Greenspan' },
  { text: '"Nobody knows more about trade than me."', by: '— Donald Trump' },
  { text: '"We have to start seeing it as the opportunity that is. And the opportunity is, in fact, in the future."', by: '— Kamala Harris' },
  { text: '"My friends, as I have discovered myself, there are no disasters, only opportunities. And, indeed, opportunities for fresh disasters."', by: '— Boris Johnson' },
];

let currentPersona = 'greenspan';
let session = null;

const inputEl       = document.getElementById('input-text');
const outputEl      = document.getElementById('output-text');
const wordCountEl   = document.getElementById('word-count');
const translateBtn  = document.getElementById('translate-btn');
const copyBtn       = document.getElementById('copy-btn');
const errorEl       = document.getElementById('error-msg');
const attributionEl = document.getElementById('attribution');
const customWrap    = document.getElementById('custom-prompt-wrap');
const customPrompt  = document.getElementById('custom-prompt');
const footerQuote   = document.getElementById('footer-quote');
const footerBy      = document.getElementById('footer-by');

// Random footer quote
const q = FOOTER_QUOTES[Math.floor(Math.random() * FOOTER_QUOTES.length)];
footerQuote.textContent = q.text;
footerBy.textContent = q.by;

// Persona buttons
document.querySelectorAll('.persona-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    currentPersona = btn.dataset.persona;
    document.querySelectorAll('.persona-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    customWrap.classList.toggle('visible', currentPersona === 'custom');
    clearOutput();
    updateButtonState();
  });
});

function countWords(text) {
  return text.trim() === '' ? 0 : text.trim().split(/\s+/).length;
}

inputEl.addEventListener('input', () => {
  const wc = countWords(inputEl.value);
  wordCountEl.textContent = `${wc} / 1000 words`;
  wordCountEl.classList.toggle('over-limit', wc > 1000);
  updateButtonState();
});

function updateButtonState() {
  const wc = countWords(inputEl.value);
  const customOk = currentPersona !== 'custom' || customPrompt.value.trim().length > 0;
  translateBtn.disabled = wc === 0 || wc > 1000 || !customOk;
}

customPrompt.addEventListener('input', updateButtonState);

function showError(msg) {
  errorEl.textContent = msg;
  errorEl.style.display = 'block';
  console.error('[Speakeasy]', msg);
}

function clearOutput() {
  outputEl.value = '';
  outputEl.classList.remove('has-content');
  attributionEl.textContent = '';
  copyBtn.disabled = true;
  errorEl.textContent = '';
  errorEl.style.display = 'none';
  hideRefinePanel();
}

// Translate — streaming
translateBtn.addEventListener('click', async () => {
  const text = inputEl.value.trim();
  const persona = PERSONAS[currentPersona];

  clearOutput();
  translateBtn.disabled = true;
  translateBtn.innerHTML = `<span class="spinner"></span>${persona.loading}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90000);

  try {
    const body = { text, persona: currentPersona };
    if (currentPersona === 'custom') body.custom_prompt = customPrompt.value.trim();

    const res = await fetch(`${API_URL}/translate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      showError(`Error ${res.status}: ${data.detail || 'Something went wrong.'}`);
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let currentEvent = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      buf += decoder.decode(value, { stream: true });
      const parts = buf.split('\n\n');
      buf = parts.pop(); // incomplete event

      for (const block of parts) {
        const lines = block.split('\n');
        let event = currentEvent;
        let data = '';
        for (const line of lines) {
          if (line.startsWith('event: ')) event = line.slice(7).trim();
          else if (line.startsWith('data: ')) data = line.slice(6);
        }
        if (!data) continue;
        let parsed;
        try { parsed = JSON.parse(data); } catch { continue; }

        if (event === 'chunk') {
          outputEl.value += parsed;
          outputEl.classList.add('has-content');
          outputEl.scrollTop = outputEl.scrollHeight;
        } else if (event === 'error') {
          showError(`API error: ${parsed}`);
        }
      }
    }

    if (outputEl.value) {
      attributionEl.textContent = `— As ${persona.name} would say`;
      copyBtn.disabled = false;
      // Seed session for refinement
      session = {
        originalInput: text,
        currentOutput: outputEl.value,
        persona: currentPersona,
        customPrompt: currentPersona === 'custom' ? customPrompt.value.trim() : '',
        history: [],
      };
      showRefinePanel();
    }

  } catch (err) {
    if (err.name === 'AbortError') {
      showError('Request timed out. Try shorter text or retry.');
    } else {
      showError(`Network error: ${err.message}`);
    }
  } finally {
    clearTimeout(timeout);
    translateBtn.innerHTML = 'Translate';
    updateButtonState();
  }
});

// ── Refinement ──────────────────────────────────────────────

const refineSection = document.getElementById('refine-section');
const chatLog       = document.getElementById('chat-log');
const refineInput   = document.getElementById('refine-input');
const refineBtn     = document.getElementById('refine-btn');
const startOverBtn  = document.getElementById('start-over-btn');

function showRefinePanel() {
  refineSection.classList.add('visible');
  refineInput.focus();
}

function hideRefinePanel() {
  refineSection.classList.remove('visible');
  chatLog.innerHTML = '';
  refineInput.value = '';
  session = null;
}

function addBubble(role, text) {
  const el = document.createElement('div');
  el.className = `chat-bubble ${role}`;
  el.textContent = text;
  chatLog.appendChild(el);
  chatLog.scrollTop = chatLog.scrollHeight;
  return el;
}

startOverBtn.addEventListener('click', () => {
  hideRefinePanel();
  clearOutput();
  inputEl.value = '';
  wordCountEl.textContent = '0 / 1000 words';
  updateButtonState();
  inputEl.focus();
});

refineInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    if (!refineBtn.disabled) refineBtn.click();
  }
});

refineBtn.addEventListener('click', async () => {
  const instruction = refineInput.value.trim();
  if (!instruction || !session) return;

  refineInput.value = '';
  refineBtn.disabled = true;
  addBubble('user', instruction);

  const aiBubble = addBubble('ai', '');
  aiBubble.classList.add('streaming');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 90000);

  try {
    const body = {
      original_input: session.originalInput,
      current_output: session.currentOutput,
      persona: session.persona,
      instruction,
      history: session.history,
    };
    if (session.customPrompt) body.custom_prompt = session.customPrompt;

    const res = await fetch(`${API_URL}/refine`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      aiBubble.textContent = `Error: ${data.detail || 'Something went wrong.'}`;
      aiBubble.classList.remove('streaming');
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let refined = '';

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const parts = buf.split('\n\n');
      buf = parts.pop();

      for (const block of parts) {
        const lines = block.split('\n');
        let event = '', data = '';
        for (const line of lines) {
          if (line.startsWith('event: ')) event = line.slice(7).trim();
          else if (line.startsWith('data: ')) data = line.slice(6);
        }
        if (!data) continue;
        let parsed;
        try { parsed = JSON.parse(data); } catch { continue; }

        if (event === 'chunk') {
          refined += parsed;
          aiBubble.textContent = refined;
          chatLog.scrollTop = chatLog.scrollHeight;
        } else if (event === 'error') {
          aiBubble.textContent = `Error: ${parsed}`;
        }
      }
    }

    if (refined) {
      aiBubble.classList.remove('streaming');
      // Update session state
      session.history.push({ role: 'user', content: instruction });
      session.history.push({ role: 'assistant', content: refined });
      session.currentOutput = refined;
      // Update main output
      outputEl.value = refined;
      outputEl.classList.add('has-content');
      copyBtn.disabled = false;
    }

  } catch (err) {
    aiBubble.textContent = err.name === 'AbortError'
      ? 'Request timed out. Try again.'
      : `Network error: ${err.message}`;
    aiBubble.classList.remove('streaming');
  } finally {
    clearTimeout(timeout);
    refineBtn.disabled = false;
    refineInput.focus();
  }
});

// Copy
copyBtn.addEventListener('click', () => {
  navigator.clipboard.writeText(outputEl.value).then(() => {
    copyBtn.textContent = 'Copied!';
    copyBtn.classList.add('copied');
    setTimeout(() => {
      copyBtn.textContent = 'Copy';
      copyBtn.classList.remove('copied');
    }, 1800);
  });
});

// Init
updateButtonState();
copyBtn.disabled = true;
