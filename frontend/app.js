const API_URL = window.SPEAKEASY_API_URL || '';

const PERSONAS = {
  greenspan: { label: 'Greenspan', name: 'Alan Greenspan', icon: '🏛️', loading: 'The Fed is deliberating...' },
  trump:     { label: 'Trump',     name: 'Donald Trump',   icon: '🦅', loading: 'Tremendous processing underway...' },
  kamala:    { label: 'Kamala',    name: 'Kamala Harris',  icon: '⭐', loading: 'Unburdened by loading...' },
  boris:     { label: 'Boris',     name: 'Boris Johnson',  icon: '🎩', loading: 'Cracking on with it, pip pip...' },
  unhinged:  { label: 'Unhinged',  name: 'Grok Unhinged',  icon: '🔥', loading: 'BRAAAAIN.EXE IS OVERCLOCKING... 🔥' },
  scalia:    { label: 'Scalia',    name: 'Antonin Scalia', icon: '⚖️', loading: 'Consulting the original text...' },
  nicusor:   { label: 'Nicușor',   name: 'Nicușor Dan',    icon: '📐', loading: 'Step by step, let\'s say...' },
  custom:    { label: 'Custom',    name: 'Custom Persona', icon: '✏️', loading: 'Channeling the persona...' },
};

const FOOTER_QUOTES = [
  { text: '"I know you think you understand what you thought I said but I\'m not sure you realize that what you heard is not what I meant."', by: '— Alan Greenspan' },
  { text: '"Nobody knows more about trade than me."', by: '— Donald Trump' },
  { text: '"We have to start seeing it as the opportunity that is. And the opportunity is, in fact, in the future."', by: '— Kamala Harris' },
  { text: '"My friends, as I have discovered myself, there are no disasters, only opportunities. And, indeed, opportunities for fresh disasters."', by: '— Boris Johnson' },
  { text: '"Pure applesauce."', by: '— Antonin Scalia' },
];

const REFINE_SUGGESTIONS = [
  { label: 'Shorter',           instruction: 'Make it shorter.' },
  { label: 'Longer',            instruction: 'Make it longer and more elaborate.' },
  { label: 'More over the top', instruction: 'Push the style further — more over the top.' },
  { label: 'Tone it down',      instruction: 'Tone the style down — subtler and more restrained.' },
];

const MAX_PREVIOUS_INSTRUCTIONS = 10;
const OUTPUT_PLACEHOLDER = 'The translation will appear here...';
const IS_MOBILE = window.matchMedia('(max-width: 768px)');

const urlPersona = new URLSearchParams(location.search).get('p');
let currentPersona = PERSONAS[urlPersona] ? urlPersona : 'greenspan';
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
const kbdHint       = document.getElementById('kbd-hint');

// Random footer quote
const q = FOOTER_QUOTES[Math.floor(Math.random() * FOOTER_QUOTES.length)];
footerQuote.textContent = q.text;
footerBy.textContent = q.by;

// Persona buttons
const personaBar = document.getElementById('persona-bar');

function selectPersona(key) {
  currentPersona = key;
  personaBar.querySelectorAll('.persona-btn').forEach(b => b.classList.toggle('active', b.dataset.persona === key));
  document.body.style.setProperty('--accent', `var(--${key})`);
  customWrap.classList.toggle('visible', key === 'custom');
  clearOutput();
  updateButtonState();
}

for (const [key, p] of Object.entries(PERSONAS)) {
  const btn = document.createElement('button');
  btn.className = 'persona-btn';
  btn.dataset.persona = key;
  btn.innerHTML = `<span class="icon">${p.icon}</span> `;
  btn.append(p.label);
  btn.addEventListener('click', () => {
    selectPersona(key);
    // Shareable link to a persona, e.g. /?p=nicusor
    history.replaceState(null, '', `?p=${key}`);
    if (key === 'custom') customPrompt.focus();
  });
  personaBar.appendChild(btn);
}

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

// Cmd/Ctrl + Enter translates from either textarea
kbdHint.textContent = `${/Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘' : 'Ctrl'} + Enter to translate`;
for (const el of [inputEl, customPrompt]) {
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !translateBtn.disabled) {
      e.preventDefault();
      translateBtn.click();
    }
  });
}

function errorDetail(res, data) {
  if (res.status === 429) return 'You have hit the hourly limit. Please try again a bit later.';
  return data.detail || 'Something went wrong.';
}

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

// Reads an SSE stream from the backend; calls onChunk per text delta.
// Returns the error message if the server sent an error event, else null.
async function readSSE(res, onChunk) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let error = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const parts = buf.split('\n\n');
    buf = parts.pop(); // incomplete event

    for (const block of parts) {
      let event = '', data = '';
      for (const line of block.split('\n')) {
        if (line.startsWith('event: ')) event = line.slice(7).trim();
        else if (line.startsWith('data: ')) data = line.slice(6);
      }
      if (!data) continue;
      let parsed;
      try { parsed = JSON.parse(data); } catch { continue; }

      if (event === 'chunk') onChunk(parsed);
      else if (event === 'error') error = parsed;
    }
  }
  return error;
}

// Translate — streaming
translateBtn.addEventListener('click', async () => {
  const text = inputEl.value.trim();
  const persona = PERSONAS[currentPersona];

  clearOutput();
  translateBtn.disabled = true;
  translateBtn.innerHTML = `<span class="spinner"></span>${persona.loading}`;
  outputEl.placeholder = persona.loading;
  if (IS_MOBILE.matches) outputEl.scrollIntoView({ behavior: 'smooth', block: 'center' });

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
      showError(errorDetail(res, data));
      return;
    }

    const error = await readSSE(res, (delta) => {
      outputEl.value += delta;
      outputEl.classList.add('has-content');
      outputEl.scrollTop = outputEl.scrollHeight;
    });

    if (error) {
      showError(`API error: ${error}`);
    } else if (outputEl.value) {
      attributionEl.textContent = `— As ${persona.name} would say`;
      copyBtn.disabled = false;
      // Seed session for refinement
      session = {
        originalInput: text,
        currentOutput: outputEl.value,
        persona: currentPersona,
        customPrompt: currentPersona === 'custom' ? customPrompt.value.trim() : '',
        instructions: [],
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
    outputEl.placeholder = OUTPUT_PLACEHOLDER;
    updateButtonState();
  }
});

// ── Refinement ──────────────────────────────────────────────

const refineSection = document.getElementById('refine-section');
const chatLog       = document.getElementById('chat-log');
const refineInput   = document.getElementById('refine-input');
const refineBtn     = document.getElementById('refine-btn');
const startOverBtn  = document.getElementById('start-over-btn');
const refineChips   = document.getElementById('refine-chips');

for (const { label, instruction } of REFINE_SUGGESTIONS) {
  const chip = document.createElement('button');
  chip.className = 'refine-chip';
  chip.textContent = label;
  chip.addEventListener('click', () => {
    if (refineBtn.disabled) return;
    refineInput.value = instruction;
    refineBtn.click();
  });
  refineChips.appendChild(chip);
}

function setRefineBusy(busy) {
  refineBtn.disabled = busy;
  refineChips.querySelectorAll('button').forEach(c => { c.disabled = busy; });
}

function showRefinePanel() {
  refineSection.classList.add('visible');
  if (!IS_MOBILE.matches) refineInput.focus(); // avoid popping the keyboard over the output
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
  setRefineBusy(true);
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
      previous_instructions: session.instructions.slice(-MAX_PREVIOUS_INSTRUCTIONS),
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
      aiBubble.textContent = `Error: ${errorDetail(res, data)}`;
      return;
    }

    let refined = '';
    const error = await readSSE(res, (delta) => {
      refined += delta;
      aiBubble.textContent = refined;
      chatLog.scrollTop = chatLog.scrollHeight;
    });

    if (error) {
      aiBubble.textContent = `Error: ${error}`;
    } else if (refined) {
      session.instructions.push(instruction);
      session.currentOutput = refined;
      outputEl.value = refined;
      outputEl.classList.add('has-content');
      copyBtn.disabled = false;
    }

  } catch (err) {
    aiBubble.textContent = err.name === 'AbortError'
      ? 'Request timed out. Try again.'
      : `Network error: ${err.message}`;
  } finally {
    clearTimeout(timeout);
    aiBubble.classList.remove('streaming');
    setRefineBusy(false);
    if (!IS_MOBILE.matches) refineInput.focus();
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
selectPersona(currentPersona);
copyBtn.disabled = true;
