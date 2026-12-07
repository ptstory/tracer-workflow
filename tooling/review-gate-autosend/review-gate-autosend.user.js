// ==UserScript==
// @name         ChatGPT review-gate autosend
// @namespace    ptstory
// @version      1.4
// @description  Auto-submits a prefilled @review-gate prompt opened via chatgpt.com/?autosend=1&q=...
// @match        https://chatgpt.com/*
// @run-at       document-start
// @noframes
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  const TAG = '[review-gate-autosend]';
  // Owners whose PRs may be auto-submitted. Add the corby repo's owner here if it isn't ptstory.
  const ALLOWED_OWNERS = ['ptstory'];
  const POLL_MS = 250;      // how often to check for the send button
  const SETTLE_MS = 1500;   // how long the composer must stay unchanged before sending
  const TIMEOUT_MS = 30000; // give up and leave the prompt for a manual send
  // ChatGPT's composer send button is labelled "Send" (verified Nov 13 2026); older labels kept as fallbacks.
  const SEND_SELECTORS = ['form button[aria-label="Send"]', 'button[data-testid="send-button"]', 'button[aria-label="Send prompt"]'];
  const COMPOSER_SELECTORS = ['form [contenteditable="true"]', 'form textarea', '#prompt-textarea'];

  // Captured at document-start: ChatGPT strips q from the URL once it has read it.
  const params = new URLSearchParams(location.search);
  console.info(TAG, 'loaded at', location.href);

  if (params.get('autosend') !== '1') {
    console.info(TAG, 'no autosend=1 in URL; doing nothing');
    return;
  }

  const prompt = params.get('q') || '';
  const match = prompt.match(/^(@review-gate https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+))(?:\n\nOperator rebaseline reason: ([^\r\n]{1,500})\nRecord this exact reason in the verdict as `rebaseline-reason: \5`\.)?(?:\n\nVerified correction record: (https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)#issuecomment-\d+))?$/);
  const head = params.get('head') || '';
  const request = params.get('request') || '';
  const correctionRecordMatches = match && match[6] && match[2].toLowerCase() === match[7].toLowerCase() && match[3].toLowerCase() === match[8].toLowerCase() && match[4] === match[9];
  if (!match || !ALLOWED_OWNERS.includes(match[2]) || (match[5] && !correctionRecordMatches) || (match[5] && !match[6]) || (match[6] && !correctionRecordMatches) || !/^[0-9a-f]{40}$/i.test(head) || !/^[0-9a-f]{64}$/.test(request)) {
    console.warn(TAG, 'refused: prompt does not match the allowed pattern or owner', JSON.stringify(prompt));
    return;
  }

  const sentKey = `review-gate-autosend:sent:${match[2].toLowerCase()}/${match[3].toLowerCase()}#${match[4]}:${head.toLowerCase()}:${request}`;
  const storage = window.localStorage;
  if (storage.getItem(sentKey)) {
    console.info(TAG, 'already sent for this PR head and request; doing nothing');
    return;
  }

  if (!navigator.locks?.request) {
    console.warn(TAG, 'cross-tab submission lock unavailable; leaving prompt for manual send');
    return;
  }

  const find = (selectors) => selectors.map((s) => document.querySelector(s)).find(Boolean);
  const composerText = () => {
    const el = find(COMPOSER_SELECTORS);
    if (!el) return '';
    return el.value ?? el.innerText ?? '';
  };

  void navigator.locks.request(sentKey, { ifAvailable: true }, async (lock) => {
    if (!lock) {
      console.info(TAG, 'another tab owns this PR-head request; doing nothing');
      return;
    }
    if (storage.getItem(sentKey)) {
      console.info(TAG, 'already sent for this PR head and request; doing nothing');
      return;
    }

    await new Promise((resolve) => {
      const started = Date.now();
      let readySince = null;
      let lastText = null;
      let lastLog = 0;

      const timer = setInterval(() => {
        const button = find(SEND_SELECTORS);
        const text = composerText();

        if (Date.now() - lastLog > 2000) {
          lastLog = Date.now();
          console.info(TAG, 'waiting', { buttonFound: !!button, buttonDisabled: button?.disabled, composerText: text });
        }

        if (!button || button.disabled || text !== prompt) {
          readySince = null;
        } else if (text !== lastText) {
          readySince = Date.now();
        } else if (readySince && Date.now() - readySince >= SETTLE_MS) {
          clearInterval(timer);
          storage.setItem(sentKey, String(Date.now()));
          button.click();
          console.info(TAG, 'sent', prompt);
          resolve();
          return;
        }
        lastText = text;

        if (Date.now() - started > TIMEOUT_MS) {
          clearInterval(timer);
          console.warn(TAG, 'not ready in time; leaving prompt for manual send');
          resolve();
        }
      }, POLL_MS);
    });
  });
})();
