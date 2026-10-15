/**
 * AiLocal 前端呼叫元件（原生 JS，無相依套件）
 * 只建立一個命名空間 window.AiLocalClient，其餘皆為區域變數。
 *
 * 用法：
 *   var ai = AiLocalClient.create({ server: 'http://192.168.1.10:8686', apiKey: 'sk-local-xxx' });
 *   ai.chat({ model: 'qwen2.5-coder:14b', messages: [...], onToken: function (t) { ... } })
 *     .then(function (fullText) { ... });
 */
(function (root) {
  'use strict';

  function create(options) {
    var server = (options.server || '').replace(/\/+$/, '');
    var apiKey = options.apiKey || '';

    function headers() {
      var h = { 'Content-Type': 'application/json' };
      if (apiKey) h.Authorization = 'Bearer ' + apiKey;
      return h;
    }

    function listModels() {
      return fetch(server + '/api/tags', { headers: headers() })
        .then(function (r) {
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        })
        .then(function (data) { return (data.models || []).map(function (m) { return m.name; }); });
    }

    /**
     * 串流對話。回傳 Promise<string>（完整回答）。
     * @param {{model:string, messages:Array, temperature?:number, onToken?:function(string), signal?:AbortSignal}} req
     */
    function chat(req) {
      var full = '';
      return fetch(server + '/v1/chat/completions', {
        method: 'POST',
        headers: headers(),
        signal: req.signal,
        body: JSON.stringify({
          model: req.model,
          messages: req.messages,
          temperature: req.temperature == null ? 0.2 : req.temperature,
          stream: true
        })
      }).then(function (res) {
        if (!res.ok) return res.text().then(function (t) { throw new Error('HTTP ' + res.status + ' ' + t); });
        var reader = res.body.getReader();
        var decoder = new TextDecoder();
        var buffer = '';

        function pump() {
          return reader.read().then(function (r) {
            if (r.done) return full;
            buffer += decoder.decode(r.value, { stream: true });
            var lines = buffer.split('\n');
            buffer = lines.pop();
            lines.forEach(function (line) {
              line = line.trim();
              if (line.indexOf('data:') !== 0) return;
              var payload = line.slice(5).trim();
              if (!payload || payload === '[DONE]') return;
              try {
                var delta = JSON.parse(payload).choices[0].delta;
                if (delta && delta.content) {
                  full += delta.content;
                  if (req.onToken) req.onToken(delta.content);
                }
              } catch (e) { /* 忽略不完整片段 */ }
            });
            return pump();
          });
        }
        return pump();
      });
    }

    return { listModels: listModels, chat: chat };
  }

  root.AiLocalClient = { create: create };
})(window);
