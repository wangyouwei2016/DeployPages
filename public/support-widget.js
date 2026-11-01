(function () {
  const SUPPORT_URL = 'https://teams.microsoft.com/l/chat/0/0?users=DevOpsPlatform.Operation@bmw-brilliance.cn';

  const style = document.createElement('style');
  style.textContent = `
    #sp-support-widget {
      position: fixed;
      right: 24px;
      bottom: 24px;
      z-index: 900;
      font-family: 'Inter', ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }

    #sp-support-widget a {
      position: relative;
      display: flex;
      align-items: center;
      justify-content: center;
      width: 48px;
      height: 48px;
      background: #171717;
      color: #ffffff;
      border-radius: 9999px;
      box-shadow: 0 4px 14px rgba(23, 23, 23, 0.24), 0 0 0 1px rgba(23, 23, 23, 0.08);
      text-decoration: none;
      transition: transform 0.18s ease, background 0.18s ease, box-shadow 0.18s ease;
    }

    #sp-support-widget a:hover {
      background: #000000;
      transform: translateY(-2px);
      box-shadow: 0 8px 22px rgba(23, 23, 23, 0.28), 0 0 0 1px rgba(23, 23, 23, 0.08);
    }

    #sp-support-widget a:active {
      transform: translateY(0);
    }

    #sp-support-widget a:focus-visible {
      outline: 2px solid #171717;
      outline-offset: 3px;
    }

    #sp-support-widget svg {
      width: 20px;
      height: 20px;
    }

    #sp-support-widget .sp-support-label {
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

    #sp-support-widget a:hover .sp-support-label,
    #sp-support-widget a:focus-visible .sp-support-label {
      opacity: 1;
      transform: translate(0, -50%);
    }

    @media (max-width: 480px) {
      #sp-support-widget {
        right: 16px;
        bottom: 16px;
      }
      #sp-support-widget a {
        width: 44px;
        height: 44px;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      #sp-support-widget a,
      #sp-support-widget .sp-support-label {
        transition: none;
      }
    }
  `;

  function translate(key, fallback) {
    return typeof window.t === 'function' ? window.t(key) : fallback;
  }

  const link = document.createElement('a');
  link.href = SUPPORT_URL;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';

  const svgNS = 'http://www.w3.org/2000/svg';
  const icon = document.createElementNS(svgNS, 'svg');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('fill', 'none');
  icon.setAttribute('stroke', 'currentColor');
  icon.setAttribute('stroke-width', '1.75');
  icon.setAttribute('stroke-linecap', 'round');
  icon.setAttribute('stroke-linejoin', 'round');
  icon.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svgNS, 'path');
  path.setAttribute('d', 'M7.9 20A9 9 0 1 0 4 16.1L2 22Z');
  icon.appendChild(path);

  const label = document.createElement('span');
  label.className = 'sp-support-label';

  function syncLabels() {
    const title = translate('widget.supportTitle', '联系运维支持');
    link.title = title;
    link.setAttribute('aria-label', translate('widget.supportAria', '联系运维支持（Microsoft Teams）'));
    label.textContent = translate('widget.support', '运维支持');
  }

  syncLabels();
  window.addEventListener('i18n:changed', syncLabels);

  link.append(icon, label);

  const widget = document.createElement('div');
  widget.id = 'sp-support-widget';
  widget.appendChild(link);

  document.head.appendChild(style);
  document.body.appendChild(widget);
})();
