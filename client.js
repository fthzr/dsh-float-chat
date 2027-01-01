window.__ModuleLoader__.load({
  id: 'dsh-draft-window',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    var h = React.createElement

    // Shared markdown renderer from the host app (KaTeX math, code blocks, tables).
    // Resolved once at load time; if the host ever changes its module layout the window falls back to plain text.
    var markdownModule = null
    try {
      var primitivesModule = require('@deepseek-ai/dsh-client-ui-primitives/client')
      markdownModule = primitivesModule && primitivesModule.MarkdownText ? primitivesModule.MarkdownText : null
    } catch (error) {
      markdownModule = null
    }

    var ROUTE = '/plugins/draft-window/api'
    var PROMPT_MAX_HEIGHT = 150
    var FONT_MIN = 11
    var FONT_MAX = 18
    var FONT_DEFAULT = 13
    var IMAGE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }
    var IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif'
    var MAX_IMAGES = 8
    var MAX_IMAGE_BYTES = 20 * 1024 * 1024
    var MAX_TOTAL_IMAGE_BYTES = 40 * 1024 * 1024

    // shared between the sidebar entry button and the overlay
    var controller = {
      toggle: null,
      pendingToggle: false,
      open: false,
      listeners: [],
      setOpen: function (next) {
        var flag = next === true
        if (controller.open === flag) return
        controller.open = flag
        var list = controller.listeners.slice()
        for (var i = 0; i < list.length; i++) {
          try { list[i](flag) } catch (error) {}
        }
      },
    }
    var pluginCtx = null

    // -----------------------------------------------------------------------
    // small helpers
    // -----------------------------------------------------------------------

    function clamp(value, low, high) {
      return Math.min(Math.max(value, low), Math.max(low, high))
    }

    function messageOf(error) {
      if (error && typeof error === 'object' && typeof error.message === 'string') return error.message
      return String(error)
    }

    function apiCall(action, payload) {
      var body = Object.assign({ action: action }, payload || {})
      return fetch(ROUTE, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
      }).then(function (response) {
        return response.text().then(function (text) {
          var data = null
          try { data = text ? JSON.parse(text) : null } catch (error) { data = null }
          if (data && data.ok === true) return data.value
          var message = data && data.error && typeof data.error.message === 'string' ? data.error.message : ('请求失败（HTTP ' + response.status + '）')
          throw new Error(message)
        })
      })
    }

    function normalizeImageType(type) {
      var t = String(type || '').toLowerCase()
      if (t === 'image/jpg') return 'image/jpeg'
      return IMAGE_TYPES[t] ? t : ''
    }

    function extensionOf(mediaType) {
      var t = normalizeImageType(mediaType)
      if (t === 'image/jpeg') return 'jpg'
      if (t === 'image/webp') return 'webp'
      if (t === 'image/gif') return 'gif'
      return 'png'
    }

    function getPastedImageFiles(event) {
      var cd = event && event.clipboardData
      var files = []
      if (!cd) return files
      if (cd.items && cd.items.length > 0) {
        for (var i = 0; i < cd.items.length; i++) {
          var item = cd.items[i]
          if (item && item.kind === 'file' && typeof item.type === 'string' && item.type.indexOf('image/') === 0) {
            var f = item.getAsFile ? item.getAsFile() : null
            if (f) files.push(f)
          }
        }
      }
      if (files.length === 0 && cd.files && cd.files.length > 0) {
        for (var j = 0; j < cd.files.length; j++) {
          var file = cd.files[j]
          if (file && typeof file.type === 'string' && file.type.indexOf('image/') === 0) files.push(file)
        }
      }
      return files
    }

    function readImageFile(file) {
      return new Promise(function (resolve, reject) {
        var mediaType = normalizeImageType(file && file.type)
        if (!mediaType) { reject(new Error('只支持 PNG / JPEG / WebP / GIF 图片')); return }
        if (file.size > MAX_IMAGE_BYTES) { reject(new Error('单张图片不能超过 ' + Math.round(MAX_IMAGE_BYTES / 1024 / 1024) + 'MB')); return }
        var reader = new FileReader()
        reader.onerror = function () { reject(new Error('读取图片失败')) }
        reader.onload = function () {
          var result = typeof reader.result === 'string' ? reader.result : ''
          var comma = result.indexOf(',')
          if (comma < 0) { reject(new Error('读取图片失败')); return }
          resolve({
            id: 'img-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
            name: String(file.name || ('clipboard.' + (IMAGE_TYPES[mediaType] || 'png'))).slice(0, 120),
            mediaType: mediaType,
            data: result.slice(comma + 1),
            size: file.size,
            dataUrl: result,
          })
        }
        reader.readAsDataURL(file)
      })
    }

    function detectDark() {
      try {
        if (document.body && document.body.hasAttribute('data-ds-dark-theme')) return true
      } catch (error) {}
      try {
        return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
      } catch (error) {
        return false
      }
    }

    function pad2(n) {
      return n < 10 ? '0' + n : String(n)
    }

    function formatTime(ts) {
      if (!Number.isFinite(ts)) return ''
      var d = new Date(ts)
      var now = new Date()
      var hm = pad2(d.getHours()) + ':' + pad2(d.getMinutes())
      if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) return '今天 ' + hm
      if (d.getFullYear() === now.getFullYear()) return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hm
      return d.getFullYear() + '/' + (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm
    }

    function findGroup(catalog, providerId) {
      if (!catalog) return null
      for (var i = 0; i < catalog.length; i++) {
        if (catalog[i].id === providerId) return catalog[i]
      }
      return null
    }

    function findModel(group, modelId) {
      if (!group || !group.models) return null
      for (var i = 0; i < group.models.length; i++) {
        if (group.models[i].id === modelId) return group.models[i]
      }
      return null
    }

    function nextSelectionOf(current, provider, modelId, info) {
      var selection = { provider: provider, model: modelId }
      var efforts = info && info.reasoning && info.reasoning.efforts ? info.reasoning.efforts : []
      if (efforts.length > 0) {
        var ids = efforts.map(function (effort) { return effort.id })
        if (current && current.reasoningEffort && ids.indexOf(current.reasoningEffort) >= 0) {
          selection.reasoningEffort = current.reasoningEffort
        } else if (info.reasoning.defaultEffort && ids.indexOf(info.reasoning.defaultEffort) >= 0) {
          selection.reasoningEffort = info.reasoning.defaultEffort
        }
      }
      return selection
    }

    function fallbackCopy(text) {
      try {
        var ta = document.createElement('textarea')
        ta.value = text
        ta.setAttribute('readonly', 'readonly')
        ta.style.position = 'fixed'
        ta.style.left = '-9999px'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        var ok = false
        try { ok = document.execCommand('copy') } catch (error) { ok = false }
        document.body.removeChild(ta)
        return ok
      } catch (error) {
        return false
      }
    }

    function detectTrigger(text, caret) {
      if (typeof text !== 'string') return null
      var pos = typeof caret === 'number' && caret >= 0 ? Math.min(caret, text.length) : text.length
      var before = text.slice(0, pos)
      var atQuoted = /(?:^|[\s(（\[【,;，；:。！？、\u4e00-\u9fff])(@"([^"\r\n]*))$/.exec(before)
      if (atQuoted && atQuoted[1] !== undefined) {
        return {
          mode: 'file',
          start: pos - atQuoted[1].length,
          end: pos,
          query: atQuoted[2] || '',
          quoted: true,
        }
      }
      var atPlain = /(?:^|[\s(（\[【,;，；:：。！？、\u4e00-\u9fff])(@([^\s)）\]】"'`,;，；：。！？、]*))$/.exec(before)
      if (atPlain && atPlain[1] !== undefined) {
        return {
          mode: 'file',
          start: pos - atPlain[1].length,
          end: pos,
          query: atPlain[2] || '',
          quoted: false,
        }
      }
      var skillMatch = /(?:^|[\s\u4e00-\u9fff])(\/([a-z0-9-]*))$/.exec(before)
      if (skillMatch && skillMatch[1] !== undefined) {
        return {
          mode: 'skill',
          start: pos - skillMatch[1].length,
          end: pos,
          query: skillMatch[2] || '',
          quoted: false,
        }
      }
      return null
    }

    function formatFileInsertion(item, preserveQuote) {
      var p = item.kind === 'directory' ? (item.path + '/') : item.path
      if (preserveQuote || /\s/.test(p)) {
        return item.kind === 'directory' ? ('@"' + p) : ('@"' + p + '" ')
      }
      return item.kind === 'directory' ? ('@' + p) : ('@' + p + ' ')
    }

    function getMainSessionId() {
      var mainId = null
      try {
        var uiSession = pluginCtx && typeof pluginCtx.get === 'function' ? pluginCtx.get('uiSession') : null
        if (uiSession && uiSession.current && uiSession.current.value && typeof uiSession.current.value.key === 'string' && uiSession.current.value.key) {
          mainId = uiSession.current.value.key
        }
      } catch (error) {}
      try {
        if (!mainId && pluginCtx && pluginCtx.sessions && pluginCtx.sessions.list) {
          var snapshot = pluginCtx.sessions.list.getSnapshot()
          var byId = snapshot && snapshot.byId ? snapshot.byId : {}
          var ids = Object.keys(byId)
          for (var i = 0; i < ids.length; i++) {
            var row = byId[ids[i]]
            if (row && row.retainedBy && typeof row.retainedBy.mainView === 'number' && row.retainedBy.mainView > 0) {
              mainId = row.id
              break
            }
          }
        }
      } catch (error) {}
      return mainId
    }

    // -----------------------------------------------------------------------
    // icons (24x24 stroke)
    // -----------------------------------------------------------------------

    function Icon(props) {
      var size = props.size || 14
      var base = {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
        style: { display: 'block', flex: '0 0 auto' },
      }
      var name = props.name
      if (name === 'send') return h('svg', base, h('path', { d: 'M12 19V5' }), h('path', { d: 'M5 12l7-7 7 7' }))
      if (name === 'stop') return h('svg', base, h('rect', { x: 7, y: 7, width: 10, height: 10, rx: 1.6, fill: 'currentColor', stroke: 'none' }))
      if (name === 'close') return h('svg', base, h('path', { d: 'M6 6l12 12' }), h('path', { d: 'M18 6L6 18' }))
      if (name === 'minus') return h('svg', base, h('path', { d: 'M5 12h14' }))
      if (name === 'chevron') return h('svg', base, h('path', { d: 'M6 9l6 6 6-6' }))
      if (name === 'chat') return h('svg', base, h('path', { d: 'M21 11.5a8.38 8.38 0 0 1-8.5 8.5 8.6 8.6 0 0 1-3.6-.78L3 21l1.78-5.9A8.5 8.5 0 1 1 21 11.5z' }))
      if (name === 'plus') return h('svg', base, h('path', { d: 'M12 5v14' }), h('path', { d: 'M5 12h14' }))
      if (name === 'file') return h('svg', base, h('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }), h('polyline', { points: '14 2 14 8 20 8' }))
      if (name === 'folder') return h('svg', base, h('path', { d: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z' }))
      if (name === 'image') return h('svg', base, h('rect', { x: 3, y: 3, width: 18, height: 18, rx: 2 }), h('circle', { cx: 8.5, cy: 8.5, r: 1.5 }), h('polyline', { points: '21 15 16 10 5 21' }))
      if (name === 'clipboard') return h('svg', base, h('path', { d: 'M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2' }), h('rect', { x: 8, y: 2, width: 8, height: 4, rx: 1 }))
      return null
    }

    // -----------------------------------------------------------------------
    // CSS
    // -----------------------------------------------------------------------

    var CSS = [
      '.dw-root{position:absolute;inset:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;font-size:13px;line-height:1.5;color:var(--dw-fg);}',
      '.dw-root *{box-sizing:border-box;}',
      '.dw-root{--dw-bg:#ffffff;--dw-bg2:#f6f7f9;--dw-fg:#1f2328;--dw-sub:#6b7280;--dw-border:#e4e7ec;--dw-hover:#eef1f5;--dw-chip:#e8effd;--dw-chip-fg:#1c3a78;--dw-accent:#3b5bdb;--dw-accent-2:#2f4bc0;--dw-shadow:0 16px 40px rgba(15,23,42,.24),0 2px 6px rgba(15,23,42,.12);--dw-tool:#f4f5f7;--dw-notice:#fff6e5;--dw-notice-fg:#8a5a00;--dw-error-bg:#fef2f1;--dw-error-fg:#b42318;--dw-focus:rgba(59,91,219,.16);}',
      '.dw-root.dw-dark{--dw-bg:#20242b;--dw-bg2:#282d36;--dw-fg:#e6e8eb;--dw-sub:#9aa3ad;--dw-border:#3a4049;--dw-hover:#303743;--dw-chip:#2b3b5e;--dw-chip-fg:#dbe6ff;--dw-accent:#6b8afd;--dw-accent-2:#5a78ea;--dw-shadow:0 16px 40px rgba(0,0,0,.5),0 2px 6px rgba(0,0,0,.35);--dw-tool:#2a3038;--dw-notice:#3a3320;--dw-notice-fg:#f0c36a;--dw-error-bg:#3c2523;--dw-error-fg:#f19a92;--dw-focus:rgba(107,138,253,.22);}',
      '.dw-win{position:absolute;display:flex;flex-direction:column;background:var(--dw-bg);color:var(--dw-fg);border:1px solid var(--dw-border);border-radius:14px;box-shadow:var(--dw-shadow);pointer-events:auto;overflow:visible;}',
      '.dw-head{flex:0 0 auto;height:42px;display:flex;align-items:center;gap:6px;padding:0 8px 0 14px;background:var(--dw-bg2);border-bottom:1px solid var(--dw-border);border-radius:14px 14px 0 0;cursor:grab;user-select:none;-webkit-user-select:none;}',
      '.dw-head:active{cursor:grabbing;}',
      '.dw-tabbar{flex:0 0 auto;display:flex;align-items:center;gap:6px;height:34px;padding:0 8px;background:var(--dw-bg2);border-bottom:1px solid var(--dw-border);}',
      '.dw-tabs{flex:1 1 auto;min-width:0;display:flex;align-items:center;gap:4px;overflow-x:auto;overflow-y:hidden;scrollbar-width:none;}',
      '.dw-tabs::-webkit-scrollbar{display:none;}',
      '.dw-tab{flex:0 0 auto;display:inline-flex;align-items:center;max-width:150px;height:26px;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--dw-sub);}',
      '.dw-tab:hover{background:var(--dw-hover);}',
      '.dw-tab-active{background:var(--dw-bg);border-color:var(--dw-border);color:var(--dw-fg);box-shadow:0 1px 2px rgba(15,23,42,.06);}',
      '.dw-tab-label{display:inline-flex;align-items:center;gap:4px;min-width:0;height:100%;padding:0 4px 0 9px;border:none;background:transparent;color:inherit;font:inherit;font-size:11.5px;font-weight:500;cursor:pointer;}',
      '.dw-tab-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dw-tab-x{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;margin-right:3px;border:none;border-radius:5px;background:transparent;color:var(--dw-sub);cursor:pointer;padding:0;flex:0 0 auto;}',
      '.dw-tab-x:hover{background:var(--dw-hover);color:var(--dw-fg);}',
      '.dw-tab-pulse{width:6px;height:6px;border-radius:50%;background:var(--dw-accent);flex:0 0 auto;animation:dw-pulse 1.1s ease-in-out infinite;}',
      '.dw-tab-add{flex:0 0 auto;width:24px;height:24px;display:inline-flex;align-items:center;justify-content:center;border:none;border-radius:7px;background:transparent;color:var(--dw-sub);cursor:pointer;padding:0;}',
      '.dw-tab-add:hover{background:var(--dw-hover);color:var(--dw-fg);}',
      '.dw-history-btn{flex:0 0 auto;height:24px;padding:0 9px;border:1px solid var(--dw-border);border-radius:7px;background:var(--dw-bg);color:var(--dw-fg);font:inherit;font-size:11.5px;cursor:pointer;font-family:inherit;}',
      '.dw-history-btn:hover{background:var(--dw-hover);}',
      '.dw-fontgroup{flex:0 0 auto;display:inline-flex;align-items:center;gap:3px;}',
      '.dw-fontbtn{flex:0 0 auto;min-width:24px;height:24px;padding:0 5px;border:1px solid var(--dw-border);border-radius:7px;background:var(--dw-bg);color:var(--dw-fg);font:inherit;font-size:11px;line-height:1;cursor:pointer;font-family:inherit;}',
      '.dw-fontbtn:hover{background:var(--dw-hover);}',
      '.dw-fontbtn:disabled{opacity:.4;cursor:default;}',
      '.dw-title{flex:1 1 auto;min-width:0;font-weight:600;font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dw-pulse{width:7px;height:7px;border-radius:50%;background:var(--dw-accent);flex:0 0 auto;animation:dw-pulse 1.1s ease-in-out infinite;}',
      '@keyframes dw-pulse{0%,100%{opacity:.25;transform:scale(.85)}50%{opacity:1;transform:scale(1)}}',
      '.dw-model{display:inline-flex;align-items:center;gap:4px;max-width:168px;min-width:0;height:24px;padding:0 7px;border-radius:8px;border:1px solid var(--dw-border);background:var(--dw-bg);color:var(--dw-fg);font-size:11.5px;font-family:inherit;cursor:pointer;}',
      '.dw-model:hover{background:var(--dw-hover);}',
      '.dw-model-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dw-iconbtn{width:26px;height:26px;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;border:none;border-radius:8px;background:transparent;color:var(--dw-sub);cursor:pointer;padding:0;}',
      '.dw-iconbtn:hover{background:var(--dw-hover);color:var(--dw-fg);}',
      '.dw-body{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;background:var(--dw-bg);border-radius:0 0 14px 14px;overflow:hidden;}',
      '.dw-msgs{flex:1 1 auto;min-height:0;overflow-y:auto;padding:12px 14px 6px;display:flex;flex-direction:column;gap:10px;scrollbar-width:thin;}',
      '.dw-msgs::-webkit-scrollbar{width:8px;}',
      '.dw-msgs::-webkit-scrollbar-thumb{background:var(--dw-border);border-radius:4px;}',
      '.dw-empty{margin:auto;max-width:260px;text-align:center;color:var(--dw-sub);font-size:12px;line-height:1.7;padding:20px 6px;}',
      '.dw-empty-icon{display:flex;justify-content:center;margin-bottom:8px;opacity:.8;}',
      '.dw-empty-title{font-size:13px;font-weight:600;color:var(--dw-fg);margin-bottom:4px;}',
      '.dw-msg-user{align-self:flex-end;max-width:86%;background:var(--dw-chip);color:var(--dw-chip-fg);border-radius:12px 12px 4px 12px;padding:7px 11px;white-space:pre-wrap;word-break:break-word;line-height:1.55;}',
      '.dw-msg-imgs{display:flex;flex-wrap:wrap;gap:5px;margin-bottom:4px;}',
      '.dw-msg-user .dw-msg-imgs:last-child{margin-bottom:0;}',
      '.dw-msg-img{display:block;max-width:100%;max-height:160px;border-radius:8px;object-fit:contain;background:rgba(127,127,127,.12);}',
      '.dw-msg-imgload{display:inline-flex;align-items:center;justify-content:center;width:48px;height:48px;border-radius:8px;background:rgba(127,127,127,.12);}',
      '.dw-msg-imgfail{font-size:11px;color:var(--dw-sub);}',
      '.dw-msg-assistant{align-self:stretch;position:relative;}',
      '.dw-msg-text{white-space:pre-wrap;word-break:break-word;line-height:1.62;padding:0 2px;}',
      '.dw-msg-md{min-width:0;--dsw-font-markdown-base:calc(13px * var(--dw-fs,1)) / calc(21px * var(--dw-fs,1)) -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;}',
      '.dw-msg-md > div > :first-child{margin-top:0;}',
      '.dw-msg-md > div > :last-child{margin-bottom:0;}',
      '.dw-msg-md > div > p{margin:9px 0;}',
      '.dw-msg-md .katex-display{overflow-x:auto;overflow-y:hidden;}',
      '.dw-activity{align-self:stretch;display:flex;align-items:center;gap:7px;padding:1px 2px;color:var(--dw-sub);font-size:11.5px;line-height:1.5;}',
      '.dw-activity-text{font-weight:500;color:var(--dw-fg);}',
      '.dw-activity-time{font-variant-numeric:tabular-nums;opacity:.85;}',
      '.dw-cursor{display:inline-block;width:7px;height:14px;background:var(--dw-accent);margin-left:2px;vertical-align:-2px;animation:dw-blink 1s steps(2,start) infinite;}',
      '@keyframes dw-blink{to{visibility:hidden}}',
      '.dw-msg-actions{display:flex;gap:6px;margin-top:4px;opacity:.65;transition:opacity .12s;flex-wrap:wrap;}',
      '.dw-msg-assistant:hover .dw-msg-actions{opacity:1;}',
      '.dw-mini{font-size:11px;padding:2px 7px;border-radius:6px;border:1px solid var(--dw-border);background:transparent;color:var(--dw-sub);cursor:pointer;font-family:inherit;}',
      '.dw-mini:hover{background:var(--dw-hover);color:var(--dw-fg);}',
      '.dw-tool{align-self:stretch;font-size:11.5px;color:var(--dw-sub);background:var(--dw-tool);border-radius:8px;padding:5px 8px;}',
      '.dw-tool-head{display:flex;align-items:center;gap:6px;}',
      '.dw-tool-details{margin-top:4px;}',
      '.dw-tool-details summary{cursor:pointer;font-size:11px;}',
      '.dw-tool-pre{margin:4px 0 0;white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10.5px;max-height:120px;overflow:auto;color:var(--dw-fg);background:transparent;}',
      '.dw-spin{display:inline-block;width:10px;height:10px;border:1.5px solid var(--dw-border);border-top-color:var(--dw-accent);border-radius:50%;animation:dw-spin .8s linear infinite;flex:0 0 auto;}',
      '@keyframes dw-spin{to{transform:rotate(360deg)}}',
      '.dw-notice{align-self:stretch;font-size:11.5px;padding:6px 9px;border-radius:8px;background:var(--dw-notice);color:var(--dw-notice-fg);display:flex;align-items:center;gap:6px;flex-wrap:wrap;}',
      '.dw-notice-error{background:var(--dw-error-bg);color:var(--dw-error-fg);}',
      '.dw-notice-info{background:var(--dw-tool);color:var(--dw-sub);}',
      '.dw-foot{position:relative;flex:0 0 auto;padding:8px 10px 10px;border-top:1px solid var(--dw-border);background:var(--dw-bg);}',
      '.dw-skills-bar{display:flex;align-items:center;flex-wrap:wrap;gap:5px;padding:0 2px 7px;}',
      '.dw-skills-label{font-size:10.5px;color:var(--dw-sub);}',
      '.dw-skill-chip{display:inline-flex;align-items:center;gap:4px;max-width:100%;padding:2px 4px 2px 7px;border-radius:999px;background:var(--dw-chip);color:var(--dw-chip-fg);font-size:11px;font-weight:500;}',
      '.dw-skill-chip-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:150px;}',
      '.dw-skill-x{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;border:none;border-radius:50%;background:transparent;color:inherit;cursor:pointer;padding:0;opacity:.75;}',
      '.dw-skill-x:hover{opacity:1;background:rgba(0,0,0,.1);}',
      '.dw-ac{position:absolute;left:10px;right:10px;bottom:calc(100% + 4px);max-height:240px;display:flex;flex-direction:column;background:var(--dw-bg);border:1px solid var(--dw-border);border-radius:10px;box-shadow:var(--dw-shadow);z-index:35;overflow:hidden;}',
      '.dw-ac-head{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:5px 10px;border-bottom:1px solid var(--dw-border);background:var(--dw-bg2);font-size:10.5px;color:var(--dw-sub);}',
      '.dw-ac-list{flex:1 1 auto;min-height:0;overflow-y:auto;padding:4px;}',
      '.dw-ac-item{width:100%;display:flex;align-items:center;gap:7px;border:none;border-radius:7px;background:transparent;color:var(--dw-fg);font:inherit;font-size:12px;padding:6px 8px;cursor:pointer;text-align:left;}',
      '.dw-ac-item:hover,.dw-ac-item-on{background:var(--dw-hover);}',
      '.dw-ac-item-icon{flex:0 0 auto;color:var(--dw-sub);display:inline-flex;align-items:center;}',
      '.dw-ac-item-main{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:1px;}',
      '.dw-ac-item-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;}',
      '.dw-ac-item-desc{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10.5px;color:var(--dw-sub);}',
      '.dw-ac-badge{flex:0 0 auto;font-size:10px;padding:1px 5px;border-radius:999px;background:var(--dw-chip);color:var(--dw-chip-fg);}',
      '.dw-ac-empty{padding:10px 10px;font-size:11.5px;color:var(--dw-sub);text-align:center;}',
      '.dw-compose{position:relative;display:flex;align-items:flex-end;gap:6px;border:1px solid var(--dw-border);border-radius:12px;padding:6px 6px 6px 8px;background:var(--dw-bg);}',
      '.dw-compose:focus-within{border-color:var(--dw-accent);box-shadow:0 0 0 3px var(--dw-focus);}',
      '.dw-input{flex:1 1 auto;min-width:0;border:none;outline:none;resize:none;background:transparent;color:var(--dw-fg);font:inherit;font-size:12.5px;line-height:1.5;padding:4px 2px;max-height:150px;overflow-y:auto;display:block;}',
      '.dw-input::placeholder{color:var(--dw-sub);}',
      '.dw-attachbar{display:flex;flex-wrap:wrap;gap:6px;padding:0 2px 7px;}',
      '.dw-attach-item{position:relative;display:inline-flex;flex:0 0 auto;}',
      '.dw-attach-thumb{display:block;width:48px;height:48px;object-fit:cover;border-radius:8px;border:1px solid var(--dw-border);background:var(--dw-bg2);}',
      '.dw-attach-x{position:absolute;top:-5px;right:-5px;width:16px;height:16px;border:none;border-radius:50%;background:rgba(31,35,40,.88);color:#fff;display:inline-flex;align-items:center;justify-content:center;padding:0;cursor:pointer;box-shadow:0 1px 3px rgba(0,0,0,.25);}',
      '.dw-attach-x:hover{background:rgba(180,35,24,.95);}',
      '.dw-imgbtn{width:28px;height:28px;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;border:none;border-radius:8px;background:transparent;color:var(--dw-sub);cursor:pointer;padding:0;}',
      '.dw-imgbtn:hover{background:var(--dw-hover);color:var(--dw-fg);}',
      '.dw-imgbtn:disabled{opacity:.38;cursor:default;}',
      '.dw-imgmenu{position:absolute;left:0;bottom:calc(100% + 6px);min-width:186px;background:var(--dw-bg);border:1px solid var(--dw-border);border-radius:10px;box-shadow:var(--dw-shadow);padding:4px;z-index:36;display:flex;flex-direction:column;gap:2px;}',
      '.dw-imgmenu-item{width:100%;display:flex;align-items:center;gap:7px;border:none;border-radius:7px;background:transparent;color:var(--dw-fg);font:inherit;font-size:12px;padding:7px 9px;cursor:pointer;text-align:left;}',
      '.dw-imgmenu-item:hover{background:var(--dw-hover);}',
      '.dw-sendbtn{width:28px;height:28px;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;border:none;border-radius:50%;background:var(--dw-accent);color:#fff;cursor:pointer;padding:0;}',
      '.dw-sendbtn:hover{background:var(--dw-accent-2);}',
      '.dw-sendbtn:disabled{opacity:.38;cursor:default;}',
      '.dw-stopbtn{width:28px;height:28px;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;border:1px solid var(--dw-border);border-radius:50%;background:var(--dw-bg);color:var(--dw-fg);cursor:pointer;padding:0;}',
      '.dw-stopbtn:hover{background:var(--dw-hover);}',
      '.dw-menu{position:absolute;right:10px;top:80px;width:min(330px,calc(100% - 20px));max-height:390px;overflow-y:auto;background:var(--dw-bg);border:1px solid var(--dw-border);border-radius:12px;box-shadow:var(--dw-shadow);padding:6px;z-index:30;}',
      '.dw-menu-group-name{font-size:10.5px;font-weight:600;color:var(--dw-sub);padding:6px 8px 3px;letter-spacing:.2px;}',
      '.dw-menu-model-block{padding:0 0 2px;}',
      '.dw-menu-model{width:100%;display:flex;align-items:center;justify-content:space-between;gap:8px;border:none;background:transparent;color:var(--dw-fg);font:inherit;font-size:12px;padding:6px 8px;border-radius:8px;cursor:pointer;text-align:left;}',
      '.dw-menu-model:hover{background:var(--dw-hover);}',
      '.dw-menu-model-on{background:var(--dw-hover);font-weight:600;}',
      '.dw-menu-model-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dw-menu-check{color:var(--dw-accent);font-size:12px;flex:0 0 auto;}',
      '.dw-menu-efforts{display:flex;flex-wrap:wrap;gap:4px;padding:2px 8px 7px 8px;}',
      '.dw-effort{font-size:10.5px;padding:2px 7px;border-radius:999px;border:1px solid var(--dw-border);background:transparent;color:var(--dw-sub);cursor:pointer;font-family:inherit;}',
      '.dw-effort:hover{background:var(--dw-hover);}',
      '.dw-effort-on{background:var(--dw-accent);border-color:var(--dw-accent);color:#fff;}',
      '.dw-toast{position:absolute;left:50%;bottom:68px;transform:translateX(-50%);padding:6px 12px;border-radius:999px;font-size:11.5px;background:rgba(31,35,40,.88);color:#fff;z-index:55;max-width:calc(100% - 24px);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;pointer-events:none;box-shadow:0 4px 12px rgba(0,0,0,.2);}',
      '.dw-toast-error{background:rgba(180,35,24,.95);}',
      '.dw-toast-ok{background:rgba(23,112,70,.95);}',
      '.dw-history-backdrop{position:absolute;inset:0;background:rgba(15,23,42,.28);border-radius:14px;display:flex;align-items:flex-start;justify-content:center;padding:78px 12px 12px;z-index:40;pointer-events:auto;}',
      '.dw-history{width:min(360px,100%);max-height:calc(100% - 20px);overflow-y:auto;background:var(--dw-bg);border:1px solid var(--dw-border);border-radius:12px;box-shadow:var(--dw-shadow);padding:8px;}',
      '.dw-history-head{display:flex;align-items:center;justify-content:space-between;padding:2px 2px 6px 6px;}',
      '.dw-history-title{font-size:12px;font-weight:600;}',
      '.dw-history-empty{padding:18px 8px;text-align:center;color:var(--dw-sub);font-size:12px;}',
      '.dw-history-row{display:flex;align-items:center;gap:6px;padding:2px 0;}',
      '.dw-history-item{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;align-items:flex-start;gap:1px;padding:6px 8px;border:none;border-radius:8px;background:transparent;color:var(--dw-fg);font:inherit;cursor:pointer;text-align:left;}',
      '.dw-history-item:hover{background:var(--dw-hover);}',
      '.dw-history-name{font-size:12px;font-weight:500;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.dw-history-time{font-size:10.5px;color:var(--dw-sub);}',
      '.dw-history-discard{flex:0 0 auto;}',
      '.dw-confirm-backdrop{position:absolute;inset:0;background:rgba(15,23,42,.38);border-radius:14px;display:flex;align-items:center;justify-content:center;z-index:45;padding:14px;pointer-events:auto;}',
      '.dw-confirm{width:min(290px,100%);background:var(--dw-bg);border:1px solid var(--dw-border);border-radius:14px;box-shadow:var(--dw-shadow);padding:14px 14px 12px;color:var(--dw-fg);}',
      '.dw-confirm-title{font-weight:600;font-size:13px;margin-bottom:6px;}',
      '.dw-confirm-text{font-size:11.5px;color:var(--dw-sub);line-height:1.65;margin-bottom:12px;}',
      '.dw-confirm-actions{display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end;}',
      '.dw-btn{font:inherit;font-size:12px;padding:5px 11px;border-radius:8px;border:1px solid var(--dw-border);background:transparent;color:var(--dw-fg);cursor:pointer;font-family:inherit;}',
      '.dw-btn:hover{background:var(--dw-hover);}',
      '.dw-btn-primary{background:var(--dw-accent);border-color:var(--dw-accent);color:#fff;}',
      '.dw-btn-primary:hover{background:var(--dw-accent-2);}',
      '.dw-btn-danger{color:#c0392b;border-color:#e3b6b0;}',
      '.dw-btn-danger:hover{background:var(--dw-error-bg);}',
      '.dw-resize{position:absolute;right:2px;bottom:2px;width:16px;height:16px;cursor:nwse-resize;opacity:.55;}',
      '.dw-resize::before{content:"";position:absolute;right:4px;bottom:4px;width:7px;height:7px;border-right:2px solid var(--dw-sub);border-bottom:2px solid var(--dw-sub);border-radius:1px;}',
      '.dw-resize:hover{opacity:1;}',
      '.dw-roottost{position:absolute;left:50%;bottom:24px;transform:translateX(-50%);padding:6px 12px;border-radius:999px;font-size:11.5px;background:rgba(180,35,24,.95);color:#fff;z-index:60;max-width:calc(100% - 24px);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;pointer-events:none;box-shadow:0 4px 12px rgba(0,0,0,.25);}',
    ].join('')
    // Scale every font-size in the floating window through one CSS variable.
    CSS = CSS.replace(/font-size:([0-9.]+)px/g, function (match, number) {
      return 'font-size:calc(' + number + 'px * var(--dw-fs, 1))'
    })

    // -----------------------------------------------------------------------
    // message list
    // -----------------------------------------------------------------------

    var imageCache = {}

    function imageKeyOf(ref) {
      return ref && typeof ref.attachmentId === 'string' ? ref.attachmentId : ''
    }

    function MessageImage(props) {
      var ref = props.imageRef
      var key = imageKeyOf(ref)
      var urlPair = React.useState(key ? (imageCache[key] || null) : null)
      var url = urlPair[0]
      var setUrl = urlPair[1]
      var failPair = React.useState(false)
      var failed = failPair[0]
      var setFailed = failPair[1]
      React.useEffect(function () {
        if (!key || url || failed) return
        var alive = true
        apiCall('image', { ref: ref }).then(function (value) {
          if (!alive) return
          if (value && typeof value.dataUrl === 'string') {
            imageCache[key] = value.dataUrl
            setUrl(value.dataUrl)
          } else {
            setFailed(true)
          }
        }).catch(function () {
          if (alive) setFailed(true)
        })
        return function () { alive = false }
      }, [key])
      if (!key || failed) return h('span', { className: 'dw-msg-imgfail' }, '[图片无法显示]')
      if (!url) return h('span', { className: 'dw-msg-imgload' }, h('span', { className: 'dw-spin' }))
      return h('img', { className: 'dw-msg-img', src: url, alt: (ref && ref.name) || '图片', title: (ref && ref.name) || '' })
    }

    function MessageImages(props) {
      var list = props.images || []
      if (list.length === 0) return null
      return h('div', { className: 'dw-msg-imgs' }, list.map(function (image, index) {
        return h(MessageImage, { key: imageKeyOf(image) || ('img' + index), imageRef: image })
      }))
    }

    function getMarkdownText() {
      if (markdownModule) return markdownModule
      try {
        var mod = require('@deepseek-ai/dsh-client-ui-primitives/client')
        markdownModule = mod && mod.MarkdownText ? mod.MarkdownText : null
      } catch (error) {}
      return markdownModule
    }

    var MD_LABELS = {
      code: {
        copyLabel: '复制',
        copiedLabel: '已复制',
        toolbarLabels: { codeLabel: '代码', wrapLabel: '自动换行', unwrapLabel: '取消换行' },
      },
      footnotes: '脚注',
    }

    function RichText(props) {
      var MarkdownText = getMarkdownText()
      var streaming = props.streaming === true
      if (MarkdownText) {
        return h('div', { className: 'dw-msg-md' },
          h(MarkdownText, { text: props.text || '', streaming: streaming, labels: MD_LABELS })
        )
      }
      return h('div', { className: 'dw-msg-text' }, props.text, streaming ? h('span', { className: 'dw-cursor' }) : null)
    }

    function activityText(activity) {
      var kind = activity && activity.kind
      if (kind === 'tool') return '正在调用工具：' + ((activity && activity.name) || '工具')
      if (kind === 'writing') return '正在回答…'
      return '思考中…'
    }

    function useActivityClock(running) {
      var pair = React.useState(0)
      var setTick = pair[1]
      React.useEffect(function () {
        if (!running) return undefined
        var timer = setInterval(function () { setTick(function (n) { return n + 1 }) }, 1000)
        return function () { clearInterval(timer) }
      }, [running])
      return Date.now()
    }

    function MessageList(props) {
      var win = props.win
      var listRef = React.useRef(null)
      var items = win.items || []
      var streamText = win.streamText || ''
      var last = items.length ? items[items.length - 1] : null
      var running = win.status === 'running'
      var activity = win.activity || null
      var now = useActivityClock(running)
      var since = activity && typeof activity.since === 'number' ? activity.since : 0
      var elapsed = running && since ? Math.max(0, Math.floor((now - since) / 1000)) : 0
      var signature = items.length + '|' + (last ? (last.id || '') : '') + '|' + (last && last.text ? last.text.length : 0) + '|' + streamText.length + '|' + (win.status || '') + '|' + (activity ? (activity.kind || '') + ':' + (activity.name || '') : '')

      React.useEffect(function () {
        var el = listRef.current
        if (el) el.scrollTop = el.scrollHeight
      }, [signature, win.id])

      var children = []

      if (items.length === 0 && !streamText) {
        children.push(h('div', { key: 'empty', className: 'dw-empty' },
          h('div', { className: 'dw-empty-icon' }, h(Icon, { name: 'chat', size: 26 })),
          h('div', { className: 'dw-empty-title' }, '草稿窗'),
          h('div', null, '随手问点什么。只能联网查资料，不会读写本地文件、不会执行命令。'),
          h('div', { style: { marginTop: '4px' } }, 'Enter 发送 · 拖动标题栏挪位置 · 右下角拉大小')
        ))
      }

      if (win.error) {
        children.push(h('div', { key: 'win-error', className: 'dw-notice dw-notice-error' },
          '连接会话失败：' + win.error,
          h('button', { type: 'button', className: 'dw-mini', onClick: function () { props.onRetry() } }, '重试连接')
        ))
      }

      items.forEach(function (item, index) {
        if (!item) return
        if (item.kind === 'user') {
          var hasImages = Array.isArray(item.images) && item.images.length > 0
          children.push(h('div', { key: item.id || ('u' + index), className: 'dw-msg-user' },
            hasImages ? h(MessageImages, { images: item.images }) : null,
            item.text ? item.text : null
          ))
        } else if (item.kind === 'assistant') {
          children.push(h('div', { key: item.id || ('a' + index), className: 'dw-msg-assistant' },
            h(RichText, { text: item.text }),
            h('div', { className: 'dw-msg-actions' },
              h('button', { type: 'button', className: 'dw-mini', onClick: function () { props.onCopy(item.text) } }, '复制'),
              h('button', { type: 'button', className: 'dw-mini', onClick: function () { props.onInsert(item.text) } }, '插入主输入框')
            )
          ))
        } else if (item.kind === 'tool') {
          children.push(h('div', { key: item.id || ('t' + index), className: 'dw-tool' },
            h('div', { className: 'dw-tool-head' },
              item.pending ? h('span', { className: 'dw-spin' }) : null,
              h('span', null, '工具 · ' + (item.name || '工具') + (item.pending ? '（运行中…）' : (item.isError ? '（出错）' : '（完成）')))
            ),
            item.text ? h('details', { className: 'dw-tool-details' },
              h('summary', null, '查看结果'),
              h('pre', { className: 'dw-tool-pre' }, item.text)
            ) : null
          ))
        } else if (item.kind === 'notice') {
          children.push(h('div', { key: item.id || ('n' + index), className: 'dw-notice' + (item.level === 'error' ? ' dw-notice-error' : (item.level === 'info' ? ' dw-notice-info' : '')) }, item.text))
        }
      })

      if (streamText) {
        children.push(h('div', { key: 'stream', className: 'dw-msg-assistant' },
          h(RichText, { text: streamText, streaming: true })
        ))
      }

      if (running) {
        children.push(h('div', { key: 'activity', className: 'dw-activity' },
          h('span', { className: 'dw-spin' }),
          h('span', { className: 'dw-activity-text' }, activityText(activity)),
          elapsed > 0 ? h('span', { className: 'dw-activity-time' }, elapsed + ' 秒') : null
        ))
      }

      return h('div', { ref: listRef, className: 'dw-msgs' }, children)
    }

    // -----------------------------------------------------------------------
    // model menu
    // -----------------------------------------------------------------------

    function ModelMenu(props) {
      var groups = props.catalog
      var selection = props.selection || {}
      var menuRef = React.useRef(null)
      React.useEffect(function () {
        var root = menuRef.current
        if (!root) return
        var el = root.querySelector('.dw-menu-model-on')
        if (el && el.scrollIntoView) {
          try { el.scrollIntoView({ block: 'nearest' }) } catch (error) {}
        }
      }, [selection.provider, selection.model])
      var children = []
      if (!groups) {
        children.push(h('div', { key: 'loading', style: { padding: '10px 8px', fontSize: 'calc(12px * var(--dw-fs, 1))', color: 'var(--dw-sub)' } }, '正在读取模型列表…'))
      } else if (groups.length === 0) {
        children.push(h('div', { key: 'none', style: { padding: '10px 8px', fontSize: 'calc(12px * var(--dw-fs, 1))', color: 'var(--dw-sub)' } }, '没有可用的模型'))
      } else {
        groups.forEach(function (group) {
          var rows = (group.models || []).map(function (model) {
            var selected = selection.provider === group.id && selection.model === model.id
            var efforts = model.reasoning && model.reasoning.efforts ? model.reasoning.efforts : []
            var showEfforts = selected && efforts.length > 0
            return h('div', { key: model.id, className: 'dw-menu-model-block' },
              h('button', {
                type: 'button',
                className: 'dw-menu-model' + (selected ? ' dw-menu-model-on' : ''),
                title: (model.description ? model.description + ' · ' : '') + group.id + '/' + model.id,
                onClick: function () { props.onSelectModel(group.id, model.id) },
              },
                h('span', { className: 'dw-menu-model-name' }, model.name || model.id),
                selected ? h('span', { className: 'dw-menu-check' }, '✓') : null
              ),
              showEfforts ? h('div', { className: 'dw-menu-efforts' },
                efforts.map(function (effort) {
                  var on = selection.reasoningEffort === effort.id || (!selection.reasoningEffort && model.reasoning.defaultEffort === effort.id)
                  return h('button', {
                    key: effort.id,
                    type: 'button',
                    className: 'dw-effort' + (on ? ' dw-effort-on' : ''),
                    title: effort.description || effort.name,
                    onClick: function () { props.onSelectEffort(effort.id) },
                  }, effort.name)
                })
              ) : null
            )
          })
          children.push(h('div', { key: group.id, className: 'dw-menu-group' },
            h('div', { className: 'dw-menu-group-name' }, group.name || group.id),
            rows
          ))
        })
      }
      return h('div', { className: 'dw-menu', 'data-dw-menu': '1', ref: menuRef }, children)
    }

    // -----------------------------------------------------------------------
    // tab bar
    // -----------------------------------------------------------------------

    function TabBar(props) {
      var tabs = props.tabs || []
      var activeId = props.activeId
      var children = []

      tabs.forEach(function (tab) {
        var active = tab.id === activeId
        var tabTip = tab.title || '草稿'
        if (tab.status === 'running') tabTip = tabTip + ' · ' + activityText(tab.activity)
        children.push(h('div', { key: tab.id, className: 'dw-tab' + (active ? ' dw-tab-active' : ''), title: tabTip },
          h('button', {
            type: 'button',
            className: 'dw-tab-label',
            'aria-label': '标签 ' + (tab.title || '草稿'),
            onClick: function () { props.onSelect(tab.id) },
          },
            tab.status === 'running' ? h('span', { className: 'dw-tab-pulse', title: activityText(tab.activity) }) : null,
            h('span', { className: 'dw-tab-text' }, tab.title || '草稿')
          ),
          h('button', {
            type: 'button',
            className: 'dw-tab-x',
            title: tab.hasMessages === true ? '关闭标签（保留到历史）' : '关闭空白标签（不计入历史）',
            'aria-label': '关闭标签 ' + (tab.title || '草稿'),
            onClick: function (event) {
              if (event && event.stopPropagation) event.stopPropagation()
              props.onCloseTab(tab.id)
            },
          }, h(Icon, { name: 'close', size: 10 }))
        ))
      })

      children.push(h('button', {
        key: 'add',
        type: 'button',
        className: 'dw-tab-add',
        title: '新建对话（新标签）',
        'aria-label': '新建标签',
        onClick: props.onNewTab,
      }, h(Icon, { name: 'plus', size: 12 })))

      return h('div', { className: 'dw-tabbar' },
        h('div', { className: 'dw-tabs' }, children),
        h('div', { className: 'dw-fontgroup', role: 'group', 'aria-label': '字体大小' },
          h('button', {
            type: 'button',
            className: 'dw-fontbtn',
            'data-dw-font': 'down',
            title: '字体缩小（当前 ' + props.fontSize + 'px）',
            'aria-label': '字体缩小',
            disabled: props.fontSize <= FONT_MIN,
            onClick: function () { props.onFontSmaller() },
          }, 'A−'),
          h('button', {
            type: 'button',
            className: 'dw-fontbtn',
            'data-dw-font': 'up',
            title: '字体放大（当前 ' + props.fontSize + 'px）',
            'aria-label': '字体放大',
            disabled: props.fontSize >= FONT_MAX,
            onClick: function () { props.onFontLarger() },
          }, 'A+')
        ),
        h('button', {
          type: 'button',
          className: 'dw-history-btn',
          title: '历史聊天记录',
          'aria-label': '历史聊天',
          onClick: props.onHistory,
        }, '历史')
      )
    }

    // -----------------------------------------------------------------------
    // history panel
    // -----------------------------------------------------------------------

    function HistoryPanel(props) {
      var drafts = props.drafts || []
      var tabs = props.tabs || []
      var openMap = {}
      tabs.forEach(function (tab) { openMap[tab.id] = true })
      var children = []
      drafts.forEach(function (draft) {
        children.push(h('div', { key: draft.id, className: 'dw-history-row' },
          h('button', {
            type: 'button',
            className: 'dw-history-item',
            'aria-label': '打开历史 ' + (draft.title || '草稿'),
            title: draft.title || '草稿',
            onClick: function () { props.onOpen(draft.id) },
          },
            h('span', { className: 'dw-history-name' }, (openMap[draft.id] ? '● ' : '') + (draft.title || '草稿')),
            h('span', { className: 'dw-history-time' }, formatTime(draft.updatedAt))
          ),
          h('button', {
            type: 'button',
            className: 'dw-mini dw-history-discard',
            title: '丢弃这个对话',
            'aria-label': '丢弃 ' + (draft.title || '草稿'),
            onClick: function () { props.onAskDiscard(draft.id) },
          }, '丢弃')
        ))
      })

      return h('div', {
        className: 'dw-history-backdrop',
        onClick: function (event) { if (event.target === event.currentTarget) props.onClose() },
      },
        h('div', { className: 'dw-history', role: 'dialog', 'aria-label': '历史聊天' },
          h('div', { className: 'dw-history-head' },
            h('span', { className: 'dw-history-title' }, '历史聊天'),
            h('button', {
              type: 'button', className: 'dw-iconbtn', title: '关闭历史', 'aria-label': '关闭历史',
              onClick: props.onClose,
            }, h(Icon, { name: 'close', size: 12 }))
          ),
          drafts.length === 0
            ? h('div', { className: 'dw-history-empty' }, '还没有草稿聊天记录。')
            : children
        )
      )
    }

    // -----------------------------------------------------------------------
    // window card
    // -----------------------------------------------------------------------

    function WindowCard(props) {
      var win = props.win
      var rect = props.rect
      var ui = props.ui || {}
      var draft = props.draft || ''
      var handlers = props.handlers
      var images = Array.isArray(props.images) ? props.images : []
      var dragRef = React.useRef(null)
      var taRef = React.useRef(null)
      var fileRef = React.useRef(null)
      var imgMenuRef = React.useRef(null)
      var acRef = React.useRef(null)
      var acSeqRef = React.useRef(0)
      var acTimerRef = React.useRef(null)
      var dismissedRef = React.useRef(null)
      var acPair = React.useState(null)
      var ac = acPair[0]
      var setAc = acPair[1]
      var acIdxPair = React.useState(0)
      var acIdx = acIdxPair[0]
      var setAcIdx = acIdxPair[1]
      var imgMenuPair = React.useState(false)
      var imgMenuOpen = imgMenuPair[0]
      var setImgMenuOpen = imgMenuPair[1]

      function closeAc(dismissKey) {
        if (acTimerRef.current) { clearTimeout(acTimerRef.current); acTimerRef.current = null }
        if (dismissKey) dismissedRef.current = dismissKey
        setAc(null)
        setAcIdx(0)
      }

      function updateAcFor(text, caret) {
        if (!win) { closeAc(null); return }
        var trig = detectTrigger(text, caret)
        if (!trig) {
          dismissedRef.current = null
          closeAc(null)
          return
        }
        var key = trig.mode + ':' + trig.start + ':' + trig.query
        if (dismissedRef.current === key) return
        if (dismissedRef.current && dismissedRef.current.indexOf(trig.mode + ':' + trig.start + ':') !== 0) {
          dismissedRef.current = null
        }
        if (acTimerRef.current) clearTimeout(acTimerRef.current)
        var seq = ++acSeqRef.current
        setAc(function (prev) {
          return {
            trigger: trig,
            key: key,
            items: prev && prev.trigger.mode === trig.mode ? prev.items : [],
            loading: true,
            hint: null,
            workspaceName: prev && prev.workspaceName ? prev.workspaceName : null,
          }
        })
        acTimerRef.current = setTimeout(function () {
          var req = trig.mode === 'file'
            ? handlers.onFetchFiles(trig.query)
            : handlers.onFetchSkills(win.id, trig.query)
          req.then(function (data) {
            if (acSeqRef.current !== seq) return
            var list = data && Array.isArray(data.items) ? data.items : []
            setAc({
              trigger: trig,
              key: key,
              items: list,
              loading: false,
              hint: data && data.hint ? data.hint : null,
              workspaceName: data && data.workspaceName ? data.workspaceName : null,
            })
            setAcIdx(0)
          }).catch(function (error) {
            if (acSeqRef.current !== seq) return
            setAc({
              trigger: trig,
              key: key,
              items: [],
              loading: false,
              hint: messageOf(error),
              workspaceName: null,
            })
            setAcIdx(0)
          })
        }, 120)
      }

      function acceptAcItem(item) {
        if (!ac || !win || !item) return
        var trig = ac.trigger
        var insertion = trig.mode === 'file'
          ? formatFileInsertion(item, trig.quoted)
          : ('/' + item.name + ' ')
        var nextText = draft.slice(0, trig.start) + insertion + draft.slice(trig.end)
        var nextCaret = trig.start + insertion.length
        handlers.onDraftChange(win.id, nextText)
        dismissedRef.current = null
        if (trig.mode === 'file' && item.kind === 'directory') {
          updateAcFor(nextText, nextCaret)
        } else {
          closeAc(null)
        }
        setTimeout(function () {
          var el = taRef.current
          if (!el) return
          try {
            el.focus()
            el.setSelectionRange(nextCaret, nextCaret)
          } catch (error) {}
        }, 0)
      }

      React.useEffect(function () {
        closeAc(null)
        setImgMenuOpen(false)
      }, [win ? win.id : ''])

      React.useEffect(function () {
        if (!imgMenuOpen) return
        function onDown(event) {
          var el = imgMenuRef.current
          if (el && event.target && el.contains(event.target)) return
          setImgMenuOpen(false)
        }
        document.addEventListener('pointerdown', onDown, true)
        return function () { document.removeEventListener('pointerdown', onDown, true) }
      }, [imgMenuOpen])

      function pickImageFile() {
        setImgMenuOpen(false)
        closeAc(null)
        if (fileRef.current) {
          try { fileRef.current.click() } catch (error) {}
        }
      }

      function pasteClipboardImage() {
        setImgMenuOpen(false)
        closeAc(null)
        handlers.onPasteClipboard(win.id)
      }

      React.useEffect(function () {
        return function () {
          if (acTimerRef.current) clearTimeout(acTimerRef.current)
        }
      }, [])

      React.useEffect(function () {
        if (!ac || !acRef.current) return
        var el = acRef.current.querySelector('[data-dw-ac-idx="' + acIdx + '"]')
        if (el && el.scrollIntoView) {
          try { el.scrollIntoView({ block: 'nearest' }) } catch (error) {}
        }
      }, [acIdx, ac])

      React.useEffect(function () {
        var el = taRef.current
        if (!el) return
        el.style.height = 'auto'
        var height = Math.min(PROMPT_MAX_HEIGHT, Math.max(28, el.scrollHeight))
        el.style.height = height + 'px'
      }, [draft])

      function startDrag(mode, event) {
        if (event.button !== undefined && event.button !== 0) return
        event.preventDefault()
        event.stopPropagation()
        dragRef.current = {
          mode: mode,
          startX: event.clientX,
          startY: event.clientY,
          ox: rect.x,
          oy: rect.y,
          ow: rect.w,
          oh: rect.h,
        }
        try { event.currentTarget.setPointerCapture(event.pointerId) } catch (error) {}
        handlers.onDragStart()
      }

      function moveDrag(event) {
        var d = dragRef.current
        if (!d) return
        var dx = event.clientX - d.startX
        var dy = event.clientY - d.startY
        var vw = props.viewport.w
        var vh = props.viewport.h
        if (d.mode === 'move') {
          var nx = clamp(d.ox + dx, 0, Math.max(0, vw - d.ow))
          var ny = clamp(d.oy + dy, 0, Math.max(0, vh - d.oh))
          handlers.onLocalRect({ x: nx, y: ny, w: d.ow, h: d.oh })
        } else {
          var nw = clamp(d.ow + dx, 320, Math.max(320, vw - d.ox))
          var nh = clamp(d.oh + dy, 220, Math.max(220, vh - d.oy))
          handlers.onLocalRect({ x: d.ox, y: d.oy, w: nw, h: nh })
        }
      }

      function endDrag(event) {
        var d = dragRef.current
        if (!d) return
        dragRef.current = null
        try { event.currentTarget.releasePointerCapture(event.pointerId) } catch (error) {}
        var dx = event.clientX - d.startX
        var dy = event.clientY - d.startY
        var vw = props.viewport.w
        var vh = props.viewport.h
        if (d.mode === 'move') {
          var nx = clamp(d.ox + dx, 0, Math.max(0, vw - d.ow))
          var ny = clamp(d.oy + dy, 0, Math.max(0, vh - d.oh))
          handlers.onCommitRect({ x: nx, y: ny, w: d.ow, h: d.oh })
        } else {
          var nw = clamp(d.ow + dx, 320, Math.max(320, vw - d.ox))
          var nh = clamp(d.oh + dy, 220, Math.max(220, vh - d.oy))
          handlers.onCommitRect({ x: d.ox, y: d.oy, w: nw, h: nh })
        }
      }

      var selection = win ? (win.selection || {}) : {}
      var modelLabel = selection.model || '模型'
      if (ui.selecting) modelLabel = '切换中…'
      var selectionText = (selection.provider || '?') + '/' + (selection.model || '?') + (selection.reasoningEffort ? ' · ' + selection.reasoningEffort : '')

      var toastClass = 'dw-toast' + (ui.toast && ui.toast.level === 'error' ? ' dw-toast-error' : (ui.toast && ui.toast.level === 'ok' ? ' dw-toast-ok' : ''))

      return h('div', {
        className: 'dw-win',
        style: { left: rect.x + 'px', top: rect.y + 'px', width: rect.w + 'px', height: rect.h + 'px', zIndex: props.zIndex },
      },
        h('div', {
          className: 'dw-head',
          onPointerDown: function (event) {
            if (event.target && event.target.closest && event.target.closest('button')) return
            startDrag('move', event)
          },
          onPointerMove: moveDrag,
          onPointerUp: endDrag,
          onPointerCancel: endDrag,
        },
          win && win.status === 'running' ? h('span', { className: 'dw-pulse', title: activityText(win.activity) }) : null,
          h('span', { className: 'dw-title', title: win && win.title }, (win && win.title) || '草稿窗'),
          win ? h('button', {
            type: 'button',
            className: 'dw-model',
            'data-dw-model-btn': '1',
            title: '切换模型（' + selectionText + '）',
            onClick: function () { handlers.onToggleMenu(win.id) },
          },
            h('span', { className: 'dw-model-text' }, modelLabel),
            h(Icon, { name: 'chevron', size: 11 })
          ) : null,
          h('button', {
            type: 'button', className: 'dw-iconbtn', title: '收起到侧栏（保留所有对话）', 'aria-label': '收起悬浮聊天窗',
            onClick: function () { handlers.onCollapse() },
          }, h(Icon, { name: 'minus', size: 14 })),
          h('button', {
            type: 'button', className: 'dw-iconbtn', title: '收起（保留所有对话）', 'aria-label': '关闭草稿窗',
            onClick: function () { handlers.onCollapse() },
          }, h(Icon, { name: 'close', size: 14 }))
        ),
        h(TabBar, {
          tabs: props.tabs,
          activeId: props.activeId,
          fontSize: props.fontSize,
          onSelect: function (id) { handlers.onSelectTab(id) },
          onCloseTab: function (id) { handlers.onCloseTab(id) },
          onNewTab: function () { handlers.onNewTab() },
          onHistory: function () { handlers.onHistory() },
          onFontSmaller: function () { handlers.onFontSmaller() },
          onFontLarger: function () { handlers.onFontLarger() },
        }),
        win
          ? h('div', { className: 'dw-body' },
              h(MessageList, {
                win: win,
                onCopy: function (text) { handlers.onCopy(win.id, text) },
                onInsert: function (text) { handlers.onInsert(win.id, text) },
                onRetry: function () { handlers.onRetryAttach(win.id) },
              }),
              h('div', { className: 'dw-foot' },
                ac ? h('div', { className: 'dw-ac', role: 'listbox', 'aria-label': ac.trigger.mode === 'file' ? '文件引用建议' : '技能建议' },
                  h('div', { className: 'dw-ac-head' },
                    h('span', null, ac.trigger.mode === 'file'
                      ? ('@ 引用文件' + (ac.workspaceName ? ' · ' + ac.workspaceName : ''))
                      : '/ 技能（启用后本标签按需使用）'),
                    h('span', null, ac.loading ? '搜索中…' : '↑↓ 选择 · Enter/Tab 确认')
                  ),
                  h('div', { className: 'dw-ac-list', ref: acRef },
                    ac.items.length > 0
                      ? ac.items.map(function (item, idx) {
                          var isFile = ac.trigger.mode === 'file'
                          var isSelected = idx === acIdx
                          var label = isFile ? (item.kind === 'directory' ? item.path + '/' : item.path) : ('/' + item.name)
                          return h('button', {
                            key: (isFile ? 'f:' : 's:') + label,
                            type: 'button',
                            role: 'option',
                            'aria-selected': isSelected ? 'true' : 'false',
                            'data-dw-ac-idx': String(idx),
                            className: 'dw-ac-item' + (isSelected ? ' dw-ac-item-on' : ''),
                            onMouseEnter: function () { setAcIdx(idx) },
                            onMouseDown: function (event) {
                              event.preventDefault()
                              acceptAcItem(item)
                            },
                          },
                            isFile ? h('span', { className: 'dw-ac-item-icon' }, h(Icon, { name: item.kind === 'directory' ? 'folder' : 'file', size: 14 })) : null,
                            h('span', { className: 'dw-ac-item-main' },
                              h('span', { className: 'dw-ac-item-name' }, label),
                              !isFile && item.description ? h('span', { className: 'dw-ac-item-desc' }, item.description) : null
                            ),
                            !isFile && item.active ? h('span', { className: 'dw-ac-badge' }, '已启用') : null
                          )
                        })
                      : h('div', { className: 'dw-ac-empty' }, ac.loading ? '正在检索…' : (ac.hint || (ac.trigger.mode === 'file' ? '没有匹配的文件' : '没有匹配的技能')))
                  )
                ) : null,
                Array.isArray(win.activatedSkills) && win.activatedSkills.length > 0 ? h('div', { className: 'dw-skills-bar', 'aria-label': '当前标签页已启用技能' },
                  h('span', { className: 'dw-skills-label' }, '已启用：'),
                  win.activatedSkills.map(function (skillName) {
                    return h('span', { key: skillName, className: 'dw-skill-chip' },
                      h('span', { className: 'dw-skill-chip-name', title: '/' + skillName + '（按需使用）' }, '/' + skillName),
                      h('button', {
                        type: 'button',
                        className: 'dw-skill-x',
                        title: '停用 /' + skillName,
                        'aria-label': '停用技能 ' + skillName,
                        onClick: function () { handlers.onDeactivateSkill(win.id, skillName) },
                      }, h(Icon, { name: 'close', size: 10 }))
                    )
                  })
                ) : null,
                images.length > 0 ? h('div', { className: 'dw-attachbar', 'aria-label': '待发送图片' },
                  images.map(function (img) {
                    return h('div', { key: img.id, className: 'dw-attach-item' },
                      h('img', { className: 'dw-attach-thumb', src: img.dataUrl, alt: img.name || '图片', title: img.name || '图片' }),
                      h('button', {
                        type: 'button',
                        className: 'dw-attach-x',
                        title: '移除这张图片',
                        'aria-label': '移除图片',
                        onClick: function () { handlers.onRemoveImage(win.id, img.id) },
                      }, h(Icon, { name: 'close', size: 9 }))
                    )
                  })
                ) : null,
                h('div', { className: 'dw-compose' },
                  h('span', { ref: imgMenuRef, style: { position: 'relative', display: 'inline-flex', flex: '0 0 auto' } },
                    h('button', {
                      type: 'button',
                      className: 'dw-imgbtn',
                      title: '添加图片（也可以直接在输入框 Ctrl+V / ⌘V 粘贴）',
                      'aria-label': '添加图片',
                      'aria-expanded': imgMenuOpen ? 'true' : 'false',
                      disabled: ui.sending === true || win.status === 'running',
                      onClick: function () { closeAc(null); setImgMenuOpen(function (v) { return !v }) },
                    }, h(Icon, { name: 'image', size: 15 })),
                    imgMenuOpen ? h('div', { className: 'dw-imgmenu', role: 'menu', 'aria-label': '添加图片' },
                      h('button', { type: 'button', role: 'menuitem', className: 'dw-imgmenu-item', onClick: pasteClipboardImage },
                        h(Icon, { name: 'clipboard', size: 13 }), '粘贴剪贴板图片'),
                      h('button', { type: 'button', role: 'menuitem', className: 'dw-imgmenu-item', onClick: pickImageFile },
                        h(Icon, { name: 'file', size: 13 }), '选择图片文件')
                    ) : null
                  ),
                  h('input', {
                    ref: fileRef,
                    type: 'file',
                    accept: IMAGE_ACCEPT,
                    multiple: true,
                    style: { display: 'none' },
                    onChange: function (event) {
                      var files = event.target.files
                      if (files && files.length > 0) handlers.onAddImageFiles(win.id, Array.prototype.slice.call(files))
                      try { event.target.value = '' } catch (error) {}
                    },
                  }),
                  h('textarea', {
                    ref: taRef,
                    className: 'dw-input',
                    rows: 1,
                    value: draft,
                    placeholder: '问点什么…（@ 文件，/ 技能，可粘贴图片）',
                    onPaste: function (event) {
                      var files = getPastedImageFiles(event)
                      if (files.length === 0) return
                      event.preventDefault()
                      closeAc(null)
                      handlers.onAddImageFiles(win.id, files)
                    },
                    onChange: function (event) {
                      var val = event.target.value
                      handlers.onDraftChange(win.id, val)
                      updateAcFor(val, event.target.selectionStart)
                    },
                    onClick: function (event) {
                      updateAcFor(event.target.value, event.target.selectionStart)
                    },
                    onKeyUp: function (event) {
                      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === 'Escape' || event.key === 'Tab') return
                      updateAcFor(event.target.value, event.target.selectionStart)
                    },
                    onKeyDown: function (event) {
                      if (ac && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                        if (event.key === 'Escape') {
                          event.preventDefault()
                          closeAc(ac.key)
                          return
                        }
                        if (ac.items.length > 0) {
                          if (event.key === 'ArrowDown') {
                            event.preventDefault()
                            setAcIdx(function (i) { return (i + 1) % ac.items.length })
                            return
                          }
                          if (event.key === 'ArrowUp') {
                            event.preventDefault()
                            setAcIdx(function (i) { return (i - 1 + ac.items.length) % ac.items.length })
                            return
                          }
                          if ((event.key === 'Enter' && !event.shiftKey) || event.key === 'Tab') {
                            event.preventDefault()
                            acceptAcItem(ac.items[acIdx] || ac.items[0])
                            return
                          }
                        }
                      }
                      if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                        event.preventDefault()
                        closeAc(null)
                        handlers.onSend(win.id)
                      }
                    },
                  }),
                  win.status === 'running' ? h('button', {
                    type: 'button', className: 'dw-stopbtn', title: '停止生成', 'aria-label': '停止生成',
                    onClick: function () { handlers.onStop(win.id) },
                  }, h(Icon, { name: 'stop', size: 12 })) : null,
                  h('button', {
                    type: 'button', className: 'dw-sendbtn', title: '发送', 'aria-label': '发送',
                    disabled: (!draft.trim() && images.length === 0) || ui.sending === true || win.status === 'running',
                    onClick: function () { closeAc(null); handlers.onSend(win.id) },
                  }, h(Icon, { name: 'send', size: 14 }))
                )
              )
            )
          : h('div', { className: 'dw-body' },
              h('div', { className: 'dw-empty' },
                h('div', { className: 'dw-empty-title' }, '没有打开的对话'),
                h('div', null, '点上方 ＋ 开一个新标签，或在「历史」里打开之前聊过的对话。'),
                h('button', {
                  type: 'button', className: 'dw-btn dw-btn-primary', style: { marginTop: '10px' },
                  onClick: function () { handlers.onNewTab() },
                }, '新建草稿对话')
              )
            ),
        ui.menuOpen && win ? h(ModelMenu, {
          catalog: props.catalog,
          selection: win.selection,
          onSelectModel: function (provider, modelId) { handlers.onSelectModel(win.id, provider, modelId) },
          onSelectEffort: function (effortId) { handlers.onSelectEffort(win.id, effortId) },
        }) : null,
        ui.historyOpen ? h(HistoryPanel, {
          drafts: props.drafts,
          tabs: props.tabs,
          onOpen: function (id) { handlers.onOpenDraft(id) },
          onAskDiscard: function (id) { handlers.onAskDiscard(id) },
          onClose: function () { handlers.onCloseHistory() },
        }) : null,
        ui.confirmDiscard ? h('div', { className: 'dw-confirm-backdrop' },
          h('div', { className: 'dw-confirm', role: 'dialog', 'aria-modal': 'true', 'aria-label': '丢弃对话' },
            h('div', { className: 'dw-confirm-title' }, '丢弃这段对话？'),
            h('div', { className: 'dw-confirm-text' }, '丢弃后，这段对话会从草稿窗历史记录中移除，且无法恢复。'),
            h('div', { className: 'dw-confirm-actions' },
              h('button', { type: 'button', className: 'dw-btn', onClick: function () { handlers.onCancelDiscard() } }, '取消'),
              h('button', { type: 'button', className: 'dw-btn dw-btn-danger', onClick: function () { handlers.onConfirmDiscard(ui.confirmDiscard) } }, '丢弃')
            )
          )
        ) : null,
        ui.toast ? h('div', { className: toastClass }, ui.toast.text) : null,
        h('div', {
          className: 'dw-resize',
          title: '拖动调整大小',
          onPointerDown: function (event) { startDrag('resize', event) },
          onPointerMove: moveDrag,
          onPointerUp: endDrag,
          onPointerCancel: endDrag,
        })
      )
    }

    // -----------------------------------------------------------------------
    // overlay root
    // -----------------------------------------------------------------------

    function DraftOverlay() {
      var statePair = React.useState({ window: { x: null, y: null, w: 500, h: 640, collapsed: true }, tabs: [], activeId: null, drafts: [], defaultSelection: null, fontSize: FONT_DEFAULT })
      var state = statePair[0]
      var setState = statePair[1]
      var draftsPair = React.useState({})
      var drafts = draftsPair[0]
      var setDrafts = draftsPair[1]
      var imagesPair = React.useState({})
      var imagesByTab = imagesPair[0]
      var setImagesByTab = imagesPair[1]
      var uiPair = React.useState({})
      var ui = uiPair[0]
      var setUi = uiPair[1]
      var winUiPair = React.useState({ historyOpen: false, confirmDiscard: null })
      var winUi = winUiPair[0]
      var setWinUi = winUiPair[1]
      var catalogPair = React.useState(null)
      var catalog = catalogPair[0]
      var setCatalog = catalogPair[1]
      var viewportPair = React.useState({ w: 1200, h: 800 })
      var viewport = viewportPair[0]
      var setViewport = viewportPair[1]
      var darkPair = React.useState(false)
      var dark = darkPair[0]
      var setDark = darkPair[1]
      var rootToastPair = React.useState(null)
      var rootToast = rootToastPair[0]
      var setRootToast = rootToastPair[1]

      var rootRef = React.useRef(null)
      var stateRef = React.useRef(state)
      stateRef.current = state
      var uiRef = React.useRef({})
      uiRef.current = ui
      var draftsRef = React.useRef({})
      draftsRef.current = drafts
      var imagesRef = React.useRef({})
      imagesRef.current = imagesByTab
      var winUiRef = React.useRef({})
      winUiRef.current = winUi
      var dragRef = React.useRef(null)
      var catalogRef = React.useRef(null)
      var pendingSelRef = React.useRef({})
      var catalogLoadingRef = React.useRef(false)
      var creatingRef = React.useRef(false)
      var togglingRef = React.useRef(false)
      var loadedRef = React.useRef(false)
      var viewportRef = React.useRef(viewport)
      viewportRef.current = viewport
      var timersRef = React.useRef({})
      var aliveRef = React.useRef(true)
      var pollBusyRef = React.useRef(false)
      var netErrorRef = React.useRef(false)
      var attachTriedRef = React.useRef({})

      // viewport measure
      React.useEffect(function () {
        aliveRef.current = true
        function measure() {
          var el = rootRef.current
          if (!el) return
          var r = el.getBoundingClientRect()
          if (r.width > 0 && r.height > 0) {
            setViewport(function (prev) {
              if (prev.w === r.width && prev.h === r.height) return prev
              return { w: r.width, h: r.height }
            })
          }
        }
        measure()
        window.addEventListener('resize', measure)
        return function () {
          aliveRef.current = false
          window.removeEventListener('resize', measure)
          var timers = timersRef.current
          timersRef.current = {}
          Object.keys(timers).forEach(function (k) { clearTimeout(timers[k]) })
        }
      }, [])

      // dark mode detection
      React.useEffect(function () {
        function update() { setDark(detectDark()) }
        update()
        var observer = null
        try {
          observer = new MutationObserver(update)
          observer.observe(document.body, { attributes: true, attributeFilter: ['data-ds-dark-theme', 'class', 'style'] })
        } catch (error) {}
        var mq = null
        try { mq = window.matchMedia('(prefers-color-scheme: dark)') } catch (error) {}
        if (mq && mq.addEventListener) mq.addEventListener('change', update)
        return function () {
          if (observer) observer.disconnect()
          if (mq && mq.removeEventListener) mq.removeEventListener('change', update)
        }
      }, [])

      function flash(id, text, level) {
        var key = 'toast:' + id
        if (timersRef.current[key]) clearTimeout(timersRef.current[key])
        setUi(function (prev) {
          var out = Object.assign({}, prev)
          out[id] = Object.assign({}, out[id] || {}, { toast: { text: text, level: level || 'info' } })
          return out
        })
        timersRef.current[key] = setTimeout(function () {
          delete timersRef.current[key]
          setUi(function (prev) {
            if (!prev[id] || !prev[id].toast || prev[id].toast.text !== text) return prev
            var out = Object.assign({}, prev)
            out[id] = Object.assign({}, out[id], { toast: null })
            return out
          })
        }, 2600)
      }

      function flashRoot(text) {
        setRootToast(text)
        if (timersRef.current.root) clearTimeout(timersRef.current.root)
        timersRef.current.root = setTimeout(function () {
          delete timersRef.current.root
          setRootToast(null)
        }, 3600)
      }

      function notify(text, level) {
        var id = stateRef.current.activeId
        if (id) flash(id, text, level)
        else flashRoot(text)
      }

      function updateUi(id, patch) {
        setUi(function (prev) {
          var out = Object.assign({}, prev)
          out[id] = Object.assign({}, out[id] || {}, patch)
          return out
        })
      }

      function applyFromPage(value) {
        if (!value) return
        loadedRef.current = true
        setState(function (prev) {
          var win = value.window ? value.window : prev.window
          if (dragRef.current && prev.window) {
            win = Object.assign({}, win, { x: prev.window.x, y: prev.window.y, w: prev.window.w, h: prev.window.h })
          }
          return {
            window: win,
            tabs: Array.isArray(value.tabs) ? value.tabs : [],
            activeId: value.activeId || null,
            drafts: Array.isArray(value.drafts) ? value.drafts : [],
            defaultSelection: value.defaultSelection || prev.defaultSelection,
            fontSize: Number.isFinite(value.fontSize) ? clamp(Math.round(value.fontSize), FONT_MIN, FONT_MAX) : prev.fontSize,
          }
        })
      }

      function adjustFontSize(next) {
        var size = clamp(Math.round(next), FONT_MIN, FONT_MAX)
        if (size === stateRef.current.fontSize) return
        setState(function (prev) { return Object.assign({}, prev, { fontSize: size }) })
        apiCall('fontSize', { fontSize: size }).then(function (value) {
          if (aliveRef.current) applyFromPage(value)
        }).catch(function (error) {
          flashRoot('调整字体大小失败：' + messageOf(error))
        })
      }

      function updateLocalRect(rect) {
        setState(function (prev) {
          return Object.assign({}, prev, { window: Object.assign({}, prev.window, { x: rect.x, y: rect.y, w: rect.w, h: rect.h }) })
        })
      }

      function findTab(id) {
        var tabs = stateRef.current.tabs || []
        for (var i = 0; i < tabs.length; i++) {
          if (tabs[i].id === id) return tabs[i]
        }
        return null
      }

      // poll page state
      React.useEffect(function () {
        function tick() {
          if (!aliveRef.current || pollBusyRef.current) return
          pollBusyRef.current = true
          apiCall('page').then(function (value) {
            if (!aliveRef.current) return
            netErrorRef.current = false
            applyFromPage(value)
          }).catch(function (error) {
            if (!aliveRef.current) return
            if (!netErrorRef.current) {
              netErrorRef.current = true
              flashRoot('草稿窗连接失败：' + messageOf(error))
            }
          }).finally(function () {
            pollBusyRef.current = false
          })
        }
        tick()
        var timer = setInterval(tick, 900)
        return function () { clearInterval(timer) }
      }, [])

      // lazily attach the active tab when the window is expanded (e.g. after reload)
      React.useEffect(function () {
        var w = state.window
        if (!w || w.collapsed === true) return
        var active = findTab(state.activeId)
        if (!active) return
        if (active.attached !== false) return
        if (attachTriedRef.current[active.id]) return
        attachTriedRef.current[active.id] = true
        apiCall('attach', { id: active.id }).then(function (value) {
          if (aliveRef.current) applyFromPage(value)
        }).catch(function (error) {
          if (aliveRef.current) flashRoot('连接会话失败：' + messageOf(error))
        })
      }, [state.window.collapsed, state.activeId, state.tabs])

      function createWindow() {
        if (creatingRef.current) return
        creatingRef.current = true
        var vp = viewportRef.current
        return apiCall('create', { vw: vp.w, vh: vp.h }).then(function (value) {
          if (!aliveRef.current) return
          applyFromPage(value)
          setWinUi(function (prev) { return Object.assign({}, prev, { historyOpen: false, confirmDiscard: null }) })
        }).catch(function (error) {
          if (aliveRef.current) flashRoot('新建草稿窗失败：' + messageOf(error))
        }).finally(function () {
          creatingRef.current = false
        })
      }

      function runToggle(current) {
        var win = current && current.window ? current.window : {}
        if (win.collapsed !== true) return collapseWindow()
        var tabs = current && Array.isArray(current.tabs) ? current.tabs : []
        var draftsList = current && Array.isArray(current.drafts) ? current.drafts : []
        if (tabs.length === 0 && draftsList.length === 0) return createWindow()
        return expandWindow()
      }

      function toggleWindow() {
        if (togglingRef.current || creatingRef.current) return
        togglingRef.current = true
        var pending
        if (!loadedRef.current) {
          pending = apiCall('page').then(function (value) {
            if (!aliveRef.current) return
            applyFromPage(value)
            return runToggle(value)
          }).catch(function (error) {
            if (aliveRef.current) flashRoot('打开悬浮聊天窗失败：' + messageOf(error))
          })
        } else {
          pending = runToggle(stateRef.current)
        }
        Promise.resolve(pending).finally(function () {
          togglingRef.current = false
        })
      }

      React.useEffect(function () {
        controller.setOpen(state.window.collapsed !== true)
      }, [state.window.collapsed])

      React.useEffect(function () {
        return function () { controller.setOpen(false) }
      }, [])

      React.useEffect(function () {
        controller.toggle = function () { toggleWindow() }
        if (controller.pendingToggle) {
          controller.pendingToggle = false
          toggleWindow()
        }
        return function () { controller.toggle = null }
      })

      function selectTab(id) {
        var current = stateRef.current
        if (current.activeId === id) return
        delete attachTriedRef.current[id]
        updateUi(id, { menuOpen: false })
        apiCall('activate', { id: id }).then(function (value) {
          if (aliveRef.current) applyFromPage(value)
        }).catch(function (error) {
          notify(messageOf(error), 'error')
        })
      }

      function closeTab(id) {
        delete attachTriedRef.current[id]
        apiCall('closeTab', { id: id }).then(function (value) {
          if (!aliveRef.current) return
          applyFromPage(value)
          setDrafts(function (prev) {
            if (!(id in prev)) return prev
            var out = Object.assign({}, prev)
            delete out[id]
            return out
          })
          setUi(function (prev) {
            if (!(id in prev)) return prev
            var out = Object.assign({}, prev)
            delete out[id]
            return out
          })
          var nextImages = Object.assign({}, imagesRef.current)
          if (id in nextImages) {
            delete nextImages[id]
            imagesRef.current = nextImages
            setImagesByTab(nextImages)
          }
        }).catch(function (error) {
          notify(messageOf(error), 'error')
        })
      }

      function openDraft(id) {
        delete attachTriedRef.current[id]
        apiCall('openDraft', { id: id }).then(function (value) {
          if (!aliveRef.current) return
          applyFromPage(value)
          setWinUi({ historyOpen: false, confirmDiscard: null })
        }).catch(function (error) {
          flashRoot('打开历史对话失败：' + messageOf(error))
        })
      }

      function addImageFiles(id, files) {
        var win = findTab(id)
        if (!win) return
        var currentUi = uiRef.current[id] || {}
        if (currentUi.sending || win.status === 'running') {
          flash(id, '等这一轮回复结束后再加图片', 'info')
          return
        }
        var list = Array.prototype.slice.call(files || []).filter(function (file) {
          return file && typeof file.type === 'string' && file.type.indexOf('image/') === 0
        })
        if (list.length === 0) {
          flash(id, '只支持 PNG / JPEG / WebP / GIF 图片', 'info')
          return
        }
        Promise.all(list.map(function (file) {
          return readImageFile(file).then(function (item) { return { ok: true, item: item } }, function (error) { return { ok: false, message: messageOf(error) } })
        })).then(function (results) {
          if (!aliveRef.current) return
          var latest = imagesRef.current[id] || []
          var totalBytes = latest.reduce(function (sum, item) { return sum + (item.size || 0) }, 0)
          var accepted = []
          var skipped = 0
          var reasons = {}
          results.forEach(function (result) {
            if (!result.ok) { skipped++; reasons[result.message] = true; return }
            var item = result.item
            if (latest.length + accepted.length >= MAX_IMAGES) { skipped++; reasons['最多 ' + MAX_IMAGES + ' 张图片'] = true; return }
            if (totalBytes + item.size > MAX_TOTAL_IMAGE_BYTES) { skipped++; reasons['图片总大小超过 ' + Math.round(MAX_TOTAL_IMAGE_BYTES / 1024 / 1024) + 'MB'] = true; return }
            totalBytes += item.size
            accepted.push(item)
          })
          if (accepted.length > 0) {
            var nextImages = Object.assign({}, imagesRef.current)
            nextImages[id] = (nextImages[id] || []).concat(accepted).slice(0, MAX_IMAGES)
            imagesRef.current = nextImages
            setImagesByTab(nextImages)
          }
          if (skipped > 0) {
            var detail = Object.keys(reasons).join('；')
            flash(id, '有 ' + skipped + ' 张图片未添加' + (detail ? '：' + detail : ''), 'info')
          }
        })
      }

      function removeImage(id, imageId) {
        var current = imagesRef.current[id] || []
        if (current.length === 0) return
        var nextImages = Object.assign({}, imagesRef.current)
        nextImages[id] = current.filter(function (item) { return item.id !== imageId })
        imagesRef.current = nextImages
        setImagesByTab(nextImages)
      }

      function pasteClipboardImage(id) {
        var win = findTab(id)
        if (!win) return
        var currentUi = uiRef.current[id] || {}
        if (currentUi.sending || win.status === 'running') {
          flash(id, '等这一轮回复结束后再加图片', 'info')
          return
        }
        var nav = typeof navigator !== 'undefined' ? navigator : null
        if (!nav || !nav.clipboard || typeof nav.clipboard.read !== 'function') {
          flash(id, '当前环境不支持直接读剪贴板，请点输入框后按 Ctrl+V / ⌘V，或选「选择图片文件」', 'info')
          return
        }
        nav.clipboard.read().then(function (items) {
          var pending = []
          for (var i = 0; i < items.length; i++) {
            var item = items[i]
            var types = Array.prototype.slice.call(item.types || [])
            var picked = ''
            for (var j = 0; j < types.length; j++) {
              if (normalizeImageType(types[j])) { picked = types[j]; break }
            }
            if (!picked) continue
            pending.push(item.getType(picked))
          }
          return Promise.all(pending)
        }).then(function (blobs) {
          if (!aliveRef.current) return
          if (!blobs || blobs.length === 0) {
            flash(id, '剪贴板里没有图片', 'info')
            return
          }
          var files = blobs.map(function (blob, index) {
            var name = '粘贴图片 ' + (index + 1) + '.' + extensionOf(blob.type)
            try {
              return new File([blob], name, { type: normalizeImageType(blob.type) })
            } catch (error) {
              try { blob.name = name } catch (e) {}
              return blob
            }
          })
          addImageFiles(id, files)
        }).catch(function () {
          if (aliveRef.current) flash(id, '读取剪贴板失败，请直接在输入框按 Ctrl+V / ⌘V，或选「选择图片文件」', 'info')
        })
      }

      function sendMessage(id) {
        var win = findTab(id)
        if (!win) return
        var currentUi = uiRef.current[id] || {}
        if (currentUi.sending) return
        var draftText = draftsRef.current[id] || ''
        var text = draftText.trim()
        var pendingImages = (imagesRef.current[id] || []).slice()
        if (!text && pendingImages.length === 0) return
        if (win.status === 'running') return
        updateUi(id, { sending: true, menuOpen: false })
        var imagesPayload = pendingImages.map(function (item) {
          return { mediaType: item.mediaType, data: item.data, name: item.name }
        })
        apiCall('send', { id: id, text: text, mainSessionId: getMainSessionId(), images: imagesPayload }).then(function (value) {
          if (!aliveRef.current) return
          applyFromPage(value)
          setDrafts(function (prev) {
            if ((prev[id] || '') !== draftText) return prev
            var out = Object.assign({}, prev)
            out[id] = ''
            return out
          })
          var nextImages = Object.assign({}, imagesRef.current)
          if (nextImages[id] && nextImages[id].length > 0) {
            delete nextImages[id]
            imagesRef.current = nextImages
            setImagesByTab(nextImages)
          }
        }).catch(function (error) {
          if (aliveRef.current) flash(id, messageOf(error), 'error')
        }).finally(function () {
          if (aliveRef.current) updateUi(id, { sending: false })
        })
      }

      function stopMessage(id) {
        apiCall('stop', { id: id }).then(function (value) {
          if (aliveRef.current) applyFromPage(value)
        }).catch(function (error) {
          flash(id, messageOf(error), 'error')
        })
      }

      function collapseWindow() {
        return apiCall('collapse').then(function (value) {
          if (!aliveRef.current) return
          applyFromPage(value)
          setUi({})
          setWinUi({ historyOpen: false, confirmDiscard: null })
        }).catch(function (error) {
          notify(messageOf(error), 'error')
        })
      }

      function expandWindow() {
        return apiCall('expand').then(function (value) {
          if (!aliveRef.current) return
          applyFromPage(value)
        }).catch(function (error) {
          flashRoot('展开草稿窗失败：' + messageOf(error))
        })
      }

      function loadCatalog() {
        if (catalogRef.current || catalogLoadingRef.current) return
        catalogLoadingRef.current = true
        apiCall('models').then(function (value) {
          if (!aliveRef.current) return
          catalogRef.current = value && value.groups ? value.groups : []
          setCatalog(catalogRef.current)
        }).catch(function (error) {
          catalogLoadingRef.current = false
          flashRoot('读取模型列表失败：' + messageOf(error))
        })
      }

      function toggleMenu(id, force) {
        var current = uiRef.current[id] || {}
        var next = force === undefined ? !current.menuOpen : force === true
        updateUi(id, { menuOpen: next })
        if (next) loadCatalog()
      }

      function applySelection(id, selection, closeMenu) {
        pendingSelRef.current[id] = selection
        updateUi(id, closeMenu ? { menuOpen: false, selecting: true } : { selecting: true })
        apiCall('selection', { id: id, selection: selection }).then(function (value) {
          if (aliveRef.current) applyFromPage(value)
        }).catch(function (error) {
          flash(id, messageOf(error), 'error')
        }).finally(function () {
          if (pendingSelRef.current[id] === selection) delete pendingSelRef.current[id]
          if (aliveRef.current) updateUi(id, { selecting: false })
        })
      }

      function selectModel(id, provider, modelId) {
        var win = findTab(id)
        if (!win) return
        var group = findGroup(catalogRef.current, provider)
        var info = findModel(group, modelId)
        var current = pendingSelRef.current[id] || win.selection
        applySelection(id, nextSelectionOf(current, provider, modelId, info), false)
      }

      function selectEffort(id, effortId) {
        var win = findTab(id)
        if (!win) return
        var base = pendingSelRef.current[id] || win.selection
        var selection = { provider: base.provider, model: base.model }
        if (effortId) selection.reasoningEffort = effortId
        applySelection(id, selection, true)
      }

      function copyTextOf(id, text) {
        function done(ok) { flash(id, ok ? '已复制' : '复制失败', ok ? 'ok' : 'error') }
        try {
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            navigator.clipboard.writeText(text).then(function () { done(true) }).catch(function () { done(fallbackCopy(text)) })
            return
          }
        } catch (error) {}
        done(fallbackCopy(text))
      }

      function insertIntoMain(id, text) {
        var mainId = getMainSessionId()
        if (!mainId) {
          flash(id, '找不到主聊天会话窗口', 'error')
          return
        }
        try {
          var shell = pluginCtx.conversation.input.shell(mainId)
          var inserted = false
          try {
            var span = shell.actions.captureInsertion()
            inserted = shell.actions.insertText(text, span) === true
          } catch (error) { inserted = false }
          if (!inserted) {
            var existing = ''
            try { existing = shell.state.getSnapshot().draft || '' } catch (error) { existing = '' }
            var next = existing && existing.trim() ? existing.replace(/\s+$/, '') + '\n\n' + text : text
            shell.actions.setDraft(next)
          }
          try { shell.focus() } catch (error) {}
          flash(id, '已插入主输入框', 'ok')
        } catch (error) {
          flash(id, '插入主输入框失败：' + messageOf(error), 'error')
        }
      }

      function retryAttach(id) {
        delete attachTriedRef.current[id]
        apiCall('attach', { id: id }).then(function (value) {
          if (aliveRef.current) applyFromPage(value)
        }).catch(function (error) {
          if (aliveRef.current) flash(id, messageOf(error), 'error')
        })
      }

      function openHistory() {
        setWinUi(function (prev) { return Object.assign({}, prev, { historyOpen: true, confirmDiscard: null }) })
        apiCall('page').then(function (value) {
          if (aliveRef.current) applyFromPage(value)
        }).catch(function () {})
      }

      function closeHistory() {
        setWinUi(function (prev) { return Object.assign({}, prev, { historyOpen: false, confirmDiscard: null }) })
      }

      function askDiscard(id) {
        setWinUi(function (prev) { return Object.assign({}, prev, { confirmDiscard: id }) })
      }

      function cancelDiscard() {
        setWinUi(function (prev) { return Object.assign({}, prev, { confirmDiscard: null }) })
      }

      function confirmDiscard(id) {
        if (!id) return
        apiCall('discard', { id: id }).then(function (value) {
          if (!aliveRef.current) return
          applyFromPage(value)
          setWinUi(function (prev) { return Object.assign({}, prev, { confirmDiscard: null }) })
          delete attachTriedRef.current[id]
          setDrafts(function (prev) {
            if (!(id in prev)) return prev
            var out = Object.assign({}, prev)
            delete out[id]
            return out
          })
          setUi(function (prev) {
            if (!(id in prev)) return prev
            var out = Object.assign({}, prev)
            delete out[id]
            return out
          })
          var nextImages = Object.assign({}, imagesRef.current)
          if (id in nextImages) {
            delete nextImages[id]
            imagesRef.current = nextImages
            setImagesByTab(nextImages)
          }
        }).catch(function (error) {
          flashRoot('丢弃失败：' + messageOf(error))
        })
      }

      function commitRect(rect) {
        dragRef.current = { dragging: true }
        updateLocalRect(rect)
        var vp = viewport
        apiCall('patch', {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          w: Math.round(rect.w),
          h: Math.round(rect.h),
          vw: vp.w,
          vh: vp.h,
        }).then(function (value) {
          if (aliveRef.current) applyFromPage(value)
        }).catch(function () {}).finally(function () {
          dragRef.current = null
        })
      }

      function rectFor(win) {
        var vw = Math.max(320, viewport.w)
        var vh = Math.max(240, viewport.h)
        var w = Math.min(win.w || 500, Math.max(280, vw - 16))
        var hgt = Math.min(win.h || 640, Math.max(220, vh - 16))
        var x = clamp(win.x === null || win.x === undefined ? 0 : win.x, 0, Math.max(0, vw - w))
        var y = clamp(win.y === null || win.y === undefined ? 0 : win.y, 0, Math.max(0, vh - hgt))
        return { x: x, y: y, w: w, h: hgt }
      }

      function fetchFiles(query) {
        return apiCall('files', { query: query, mainSessionId: getMainSessionId() })
      }

      function fetchSkills(id, query) {
        return apiCall('skills', { id: id, query: query, mainSessionId: getMainSessionId() })
      }

      function deactivateSkill(id, skillName) {
        apiCall('deactivateSkill', { id: id, name: skillName }).then(function (value) {
          if (aliveRef.current) applyFromPage(value)
        }).catch(function (error) {
          flash(id, messageOf(error), 'error')
        })
      }

      var handlers = {
        onDraftChange: function (id, text) {
          setDrafts(function (prev) {
            var out = Object.assign({}, prev)
            out[id] = text
            return out
          })
        },
        onAddImageFiles: addImageFiles,
        onRemoveImage: removeImage,
        onPasteClipboard: pasteClipboardImage,
        onSend: sendMessage,
        onStop: stopMessage,
        onCollapse: collapseWindow,
        onExpand: expandWindow,
        onSelectTab: selectTab,
        onCloseTab: closeTab,
        onNewTab: createWindow,
        onHistory: openHistory,
        onCloseHistory: closeHistory,
        onOpenDraft: openDraft,
        onAskDiscard: askDiscard,
        onCancelDiscard: cancelDiscard,
        onConfirmDiscard: confirmDiscard,
        onToggleMenu: toggleMenu,
        onSelectModel: selectModel,
        onSelectEffort: selectEffort,
        onCopy: copyTextOf,
        onInsert: insertIntoMain,
        onRetryAttach: retryAttach,
        onFetchFiles: fetchFiles,
        onFetchSkills: fetchSkills,
        onDeactivateSkill: deactivateSkill,
        onFontSmaller: function () { adjustFontSize((stateRef.current.fontSize || FONT_DEFAULT) - 1) },
        onFontLarger: function () { adjustFontSize((stateRef.current.fontSize || FONT_DEFAULT) + 1) },
        onDragStart: function () { dragRef.current = { dragging: true } },
        onLocalRect: updateLocalRect,
        onCommitRect: commitRect,
      }

      var activeTab = null
      var activeId = state.activeId
      for (var i = 0; i < state.tabs.length; i++) {
        if (state.tabs[i].id === activeId) { activeTab = state.tabs[i]; break }
      }
      var collapsed = state.window.collapsed === true

      var children = [
        h('style', { key: 'css' }, CSS),
      ]

      if (!collapsed) {
        var activeUi = (activeTab && ui[activeTab.id]) || {}
        var mergedUi = Object.assign({}, activeUi, {
          historyOpen: winUi.historyOpen === true,
          confirmDiscard: winUi.confirmDiscard || null,
        })
        children.push(h(WindowCard, {
          key: 'window',
          win: activeTab,
          rect: rectFor(state.window),
          tabs: state.tabs,
          drafts: state.drafts,
          activeId: state.activeId,
          draft: activeTab ? (drafts[activeTab.id] || '') : '',
          images: activeTab ? (imagesByTab[activeTab.id] || []) : [],
          ui: mergedUi,
          catalog: catalog,
          viewport: viewport,
          fontSize: state.fontSize || FONT_DEFAULT,
          handlers: handlers,
          zIndex: 10,
        }))
      }

      if (rootToast) children.push(h('div', { key: 'roottost', className: 'dw-roottost' }, rootToast))

      return h('div', {
        ref: rootRef,
        className: 'dw-root' + (dark ? ' dw-dark' : ''),
        style: { pointerEvents: 'none', '--dw-fs': String((state.fontSize || FONT_DEFAULT) / FONT_DEFAULT) },
      }, children)
    }

    // -----------------------------------------------------------------------
    // sidebar entry button
    // -----------------------------------------------------------------------

    function DraftEntryButton(props) {
      var wide = props.wide !== false
      var hoverState = React.useState(false)
      var hovered = hoverState[0]
      var setHovered = hoverState[1]
      var focusState = React.useState(false)
      var focused = focusState[0]
      var setFocused = focusState[1]
      var openState = React.useState(controller.open === true)
      var isOpen = openState[0]
      var setIsOpen = openState[1]
      var title = '悬浮聊天窗'

      React.useEffect(function () {
        function sync(next) { setIsOpen(next === true) }
        controller.listeners.push(sync)
        sync(controller.open === true)
        return function () {
          var idx = controller.listeners.indexOf(sync)
          if (idx >= 0) controller.listeners.splice(idx, 1)
        }
      }, [])

      var interactive = hovered || focused
      var buttonStyle = {
        position: 'relative',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: wide ? 'flex-start' : 'center',
        gap: wide ? '8px' : '0',
        width: wide ? '100%' : '36px',
        maxWidth: '100%',
        minWidth: 0,
        height: '36px',
        padding: wide ? '0 10px' : '0',
        margin: wide ? '0' : '0 auto',
        border: 0,
        borderRadius: '10px',
        backgroundColor: (interactive || isOpen) ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent',
        color: (interactive || isOpen) ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)',
        fontFamily: 'inherit',
        fontSize: '13px',
        fontWeight: 500,
        lineHeight: 1,
        cursor: 'pointer',
        transition: 'background-color 140ms ease, color 140ms ease',
        boxSizing: 'border-box',
        overflow: 'hidden',
        textAlign: 'left',
        whiteSpace: 'nowrap',
        userSelect: 'none',
        outline: focused ? '2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))' : 'none',
        outlineOffset: '-2px',
        WebkitTapHighlightColor: 'transparent',
      }

      return h('button', {
        type: 'button',
        title: isOpen ? '悬浮聊天窗（点击收起）' : '悬浮聊天窗（点击打开）',
        'aria-label': title,
        'aria-pressed': isOpen ? 'true' : 'false',
        'data-testid': 'draft-window-new-button',
        onClick: function () {
          if (controller.toggle) controller.toggle()
          else controller.pendingToggle = true
        },
        onMouseEnter: function () { setHovered(true) },
        onMouseLeave: function () { setHovered(false) },
        onFocus: function (event) {
          var visible = true
          try { visible = event.currentTarget.matches(':focus-visible') } catch (error) { visible = true }
          setFocused(visible)
        },
        onBlur: function () { setFocused(false) },
        style: buttonStyle,
      },
        h('span', {
          'aria-hidden': 'true',
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            width: '20px',
            height: '20px',
            flexShrink: 0,
          },
        }, h(Icon, { name: 'chat', size: 17 })),
        wide ? h('span', { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' } }, title) : null
      )
    }

    // -----------------------------------------------------------------------
    // apply
    // -----------------------------------------------------------------------

    function apply(ctx) {
      pluginCtx = ctx
      ctx.effect(function () {
        return ctx.slots.inject('sidebar.footer.action', function () {
          return ctx.slots.register({
            name: 'sidebar.footer.action',
            id: 'draft-window',
            order: 55,
            label: function () { return '悬浮聊天窗' },
          }, DraftEntryButton)
        })
      }, 'draft-window: sidebar entry')

      ctx.effect(function () {
        return ctx.slots.inject('shell.overlay', function () {
          return ctx.slots.register({
            name: 'shell.overlay',
            id: 'draft-window-overlay',
            order: 50,
          }, DraftOverlay)
        })
      }, 'draft-window: overlay')
    }

    exports.inject = ['slots', 'sessions', 'conversation']
    exports.apply = apply
    return module.exports
  },
})
