(function () {
  const ASSISTANT_URL = 'https://assistant.agentic-ai.ali.bba.cloud.bmw/';

  const style = document.createElement('style');
  style.textContent = `
    #sp-assistant-widget {
      position: fixed;
      right: 24px;
      bottom: 24px;
      z-index: 900;
      font-family: 'Inter', ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }

    #sp-assistant-frame {
      position: fixed;
      right: 24px;
      bottom: 88px;
      width: 560px;
      height: 640px;
      max-width: calc(100vw - 32px);
      max-height: calc(100vh - 120px);
      display: none;
      flex-direction: column;
      background: #ffffff;
      border: 1px solid #ebebeb;
      border-radius: 16px;
      box-shadow: 0 12px 40px rgba(0, 0, 0, 0.18), 0 0 0 1px rgba(0, 0, 0, 0.04);
      overflow: hidden;
      z-index: 899;
      opacity: 0;
      transform: translateY(8px) scale(0.98);
      transition: opacity 0.18s ease, transform 0.18s ease;
    }

    #sp-assistant-frame.is-open {
      opacity: 1;
      transform: translateY(0) scale(1);
    }

    #sp-assistant-frame iframe {
      flex: 1;
      width: 100%;
      border: 0;
      display: block;
    }

    #sp-assistant-widget button {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: center;
      width: 48px;
      height: 48px;
      background: #171717;
      color: #ffffff;
      border: 0;
      border-radius: 9999px;
      cursor: pointer;
      box-shadow: 0 4px 14px rgba(23, 23, 23, 0.24), 0 0 0 1px rgba(23, 23, 23, 0.08);
      transition: transform 0.18s ease, background 0.18s ease, box-shadow 0.18s ease;
    }

    #sp-assistant-widget button:hover {
      background: #000000;
      transform: translateY(-2px);
      box-shadow: 0 8px 22px rgba(23, 23, 23, 0.28), 0 0 0 1px rgba(23, 23, 23, 0.08);
    }

    #sp-assistant-widget button:active {
      transform: translateY(0);
    }

    #sp-assistant-widget button:focus-visible {
      outline: 2px solid #171717;
      outline-offset: 3px;
    }

    #sp-assistant-widget svg {
      width: 20px;
      height: 20px;
    }

    #sp-assistant-widget .sp-assistant-icon-close {
      display: none;
    }

    #sp-assistant-widget.is-open .sp-assistant-icon-chat {
      display: none;
    }

    #sp-assistant-widget.is-open .sp-assistant-icon-close {
      display: block;
    }

    #sp-assistant-widget .sp-assistant-label {
      position: absolute;
      right: calc(100% + 12px);
      top: 50%;
      transform: translate(4px, -50%);
      padding: 8px 12px;
      background: #ffffff;
      color: #171717;
      border-radius: 9999px;
      box-shadow: 0 0 0 1px #ebebeb, 0 4px 12px rgba(0, 0, 0, 0.1);
      font-size: 12px;
      font-weight: 500;
      line-height: 1;
      letter-spacing: -0.01em;
      white-space: nowrap;
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.15s ease, transform 0.15s ease;
    }

    #sp-assistant-widget button:hover .sp-assistant-label,
    #sp-assistant-widget button:focus-visible .sp-assistant-label {
      opacity: 1;
      transform: translate(0, -50%);
    }

    #sp-assistant-widget.is-open .sp-assistant-label {
      display: none;
    }

    @media (max-width: 480px) {
      #sp-assistant-widget {
        right: 16px;
        bottom: 16px;
      }
      #sp-assistant-widget button {
        width: 44px;
        height: 44px;
      }
      #sp-assistant-frame {
        right: 16px;
        bottom: 72px;
        height: calc(100vh - 104px);
      }
    }

    @media (prefers-reduced-motion: reduce) {
      #sp-assistant-widget button,
      #sp-assistant-widget .sp-assistant-label,
      #sp-assistant-frame {
        transition: none;
      }
    }
  `;

  function translate(key, fallback) {
    return typeof window.t === 'function' ? window.t(key) : fallback;
  }

  const svgNS = 'http://www.w3.org/2000/svg';

  function createIcon(className, d) {
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.75');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(svgNS, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
    svg.classList.add(className);
    return svg;
  }

  const chatIcon = createIcon(
    'sp-assistant-icon-chat',
    'M7.9 20A9 9 0 1 0 4 16.1L2 22Z'
  );
  const closeIcon = createIcon(
    'sp-assistant-icon-close',
    'M6 6l12 12M18 6L6 18'
  );

  const label = document.createElement('span');
  label.className = 'sp-assistant-label';

  const button = document.createElement('button');
  button.type = 'button';
  button.append(chatIcon, closeIcon, label);

  const frame = document.createElement('div');
  frame.id = 'sp-assistant-frame';

  const iframe = document.createElement('iframe');
  iframe.src = ASSISTANT_URL;
  iframe.title = 'Assistant';
  iframe.setAttribute('allow', 'clipboard-write');
  // Apply least-privilege sandbox: allow scripts and same-origin for the
  // trusted assistant app, but block top-navigation, forms, popups, etc.
  iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-popups');
  frame.appendChild(iframe);

  let loaded = false;
  // Track open state as a boolean rather than inspecting frame.style.display,
  // which is a stringly-typed representation prone to drift.
  let isOpen = false;

  function setOpen(open) {
    isOpen = open;
    frame.style.display = open ? 'flex' : 'none';
    if (open) {
      frame.classList.add('is-open');
    } else {
      frame.classList.remove('is-open');
    }
    widget.classList.toggle('is-open', open);
    button.setAttribute('aria-expanded', String(open));
  }

  function toggle() {
    setOpen(!isOpen);
  }

  button.addEventListener('click', toggle);

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && isOpen) {
      setOpen(false);
    }
  });

  document.addEventListener('pointerdown', function (e) {
    if (!isOpen) return;
    if (frame.contains(e.target) || widget.contains(e.target)) return;
    setOpen(false);
  }, true);

  function syncLabels() {
    const title = translate('widget.assistantTitle', '打开 AI 助手');
    button.title = title;
    button.setAttribute('aria-label', translate('widget.assistantAria', '打开 AI 助手'));
    // Preserve the current expanded state instead of unconditionally resetting
    // to 'false', which would desync aria-expanded from the actual open state.
    button.setAttribute('aria-expanded', String(isOpen));
    label.textContent = translate('widget.assistant', 'AI 助手');
    iframe.title = translate('widget.assistantTitle', 'AI 助手');
  }

  const widget = document.createElement('div');
  widget.id = 'sp-assistant-widget';
  widget.appendChild(button);

  // Guard against being loaded in <head> before <body> exists. Appending to
  // null would throw and break the whole widget initialization.
  if (document.head) document.head.appendChild(style);
  if (document.body) {
    document.body.appendChild(frame);
    document.body.appendChild(widget);
  } else {
    // Defer until DOMContentLoaded if <body> isn't parsed yet.
    document.addEventListener('DOMContentLoaded', () => {
      document.body.appendChild(frame);
      document.body.appendChild(widget);
    });
  }

  syncLabels();
  window.addEventListener('i18n:changed', syncLabels);
})();
