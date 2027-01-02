(function () {
  'use strict';

  function getCsrfToken() {
    var meta = document.querySelector('meta[name="csrf-token"]');
    if (meta && meta.content) return meta.content;
    var input = document.querySelector('input[name="_csrf"]');
    return input ? input.value : '';
  }

  function formatBytes(bytes) {
    if (bytes === null || bytes === undefined || !isFinite(bytes)) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function formatElapsed(iso) {
    if (!iso) return '';
    var ms = Date.now() - Date.parse(iso);
    if (!isFinite(ms) || ms < 0) return '';
    var sec = Math.floor(ms / 1000);
    if (sec < 60) return sec + 's ago';
    var min = Math.floor(sec / 60);
    if (min < 60) return min + 'm ago';
    return Math.floor(min / 60) + 'h ago';
  }

  window.bhBackgroundTasksStore = function () {
    return {
      open: false,
      tasks: [],
      activeCount: 0,
      failedCount: 0,
      loading: false,
      pollTimer: null,
      initialized: false,

      init() {
        if (this.initialized) return;
        this.initialized = true;
        this.refresh();
        document.addEventListener('visibilitychange', () => {
          if (!document.hidden) this.refresh();
        });
        window.addEventListener('bh:task-updated', () => this.refresh());
      },

      scheduleNext() {
        if (this.pollTimer) clearTimeout(this.pollTimer);
        if (document.hidden) return;
        var interval = this.activeCount > 0 ? 2000 : 15000;
        this.pollTimer = setTimeout(() => this.refresh(), interval);
      },

      async refresh() {
        try {
          var res = await fetch('/api/v1/tasks', {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' },
            cache: 'no-store',
          });
          if (!res.ok) return;
          var data = await res.json();
          if (data && data.ok) {
            this.tasks = Array.isArray(data.tasks) ? data.tasks : [];
            this.activeCount = Number(data.activeCount || 0);
            this.failedCount = Number(data.failedCount || 0);
          }
        } catch (_err) {
          // Transient network errors never break UI
        } finally {
          this.scheduleNext();
        }
      },

      async retryTask(taskId) {
        try {
          await fetch('/api/v1/tasks/' + encodeURIComponent(taskId) + '/retry', {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/json',
              'X-CSRF-Token': getCsrfToken(),
            },
            body: JSON.stringify({ _csrf: getCsrfToken() }),
          });
          await this.refresh();
        } catch (_err) {}
      },

      async cancelTask(taskId) {
        try {
          await fetch('/api/v1/tasks/' + encodeURIComponent(taskId) + '/cancel', {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/json',
              'X-CSRF-Token': getCsrfToken(),
            },
            body: JSON.stringify({ _csrf: getCsrfToken() }),
          });
          await this.refresh();
        } catch (_err) {}
      },

      async clearCompleted() {
        try {
          await fetch('/api/v1/tasks/clear-completed', {
            method: 'POST',
            credentials: 'same-origin',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/json',
              'X-CSRF-Token': getCsrfToken(),
            },
            body: JSON.stringify({ _csrf: getCsrfToken() }),
          });
          await this.refresh();
        } catch (_err) {}
      },

      formatBytes: formatBytes,
      formatElapsed: formatElapsed,
    };
  };

  /**
   * Non-blocking async form submission helper with immediate orange spinner feedback,
   * duplicate-click prevention, live task polling, and zero forced page reloads.
   */
  window.bhSubmitAsyncTask = async function (form, opts) {
    opts = opts || {};
    var btn = form.querySelector('button[type="submit"]');
    if (btn && btn.dataset.bhBusy === '1') return null;

    var origHtml = btn ? btn.innerHTML : '';
    var pendingLabel = opts.pendingLabel || 'Working…';
    if (btn) {
      btn.dataset.bhBusy = '1';
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
      btn.innerHTML = '<span class="bh-spinner-sm" aria-hidden="true"></span><span>' + pendingLabel + '</span>';
    }

    try {
      var formData = new FormData(form);
      var params = new URLSearchParams();
      formData.forEach(function (v, k) {
        params.append(k, String(v));
      });
      var csrf = getCsrfToken() || params.get('_csrf') || '';
      var res = await fetch(form.getAttribute('action'), {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          Accept: 'application/json',
          'X-BH-Async': '1',
          'X-CSRF-Token': csrf,
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        },
        body: params.toString(),
      });
      var data = await res.json().catch(function () {
        return { ok: false, error: 'Unexpected server response (' + res.status + ')' };
      });
      window.dispatchEvent(new CustomEvent('bh:task-updated', { detail: data }));

      if (data && data.task && typeof opts.onAccepted === 'function') {
        opts.onAccepted(data.task, data);
      }

      if (data && data.task && (data.task.status === 'queued' || data.task.status === 'running')) {
        var taskId = data.task.id;
        while (true) {
          await new Promise(function (r) { setTimeout(r, 900); });
          var poll = await fetch('/api/v1/tasks/' + encodeURIComponent(taskId), {
            credentials: 'same-origin',
            headers: { Accept: 'application/json' },
            cache: 'no-store',
          }).catch(function () { return null; });
          if (!poll || !poll.ok) continue;
          var pollJson = await poll.json().catch(function () { return null; });
          if (!pollJson || !pollJson.task) continue;
          if (typeof opts.onProgress === 'function') opts.onProgress(pollJson.task);
          window.dispatchEvent(new CustomEvent('bh:task-updated', { detail: pollJson }));
          if (
            pollJson.task.status === 'completed' ||
            pollJson.task.status === 'failed' ||
            pollJson.task.status === 'cancelled'
          ) {
            if (typeof opts.onComplete === 'function') opts.onComplete(pollJson.task);
            return pollJson.task;
          }
        }
      } else {
        if (typeof opts.onComplete === 'function') opts.onComplete(data.task || data);
        return data;
      }
    } catch (err) {
      if (typeof opts.onError === 'function') opts.onError(err);
      return null;
    } finally {
      if (btn) {
        btn.dataset.bhBusy = '0';
        btn.disabled = false;
        btn.removeAttribute('aria-busy');
        btn.innerHTML = origHtml;
      }
    }
  };

  // Progressive enhancement: auto-wire any form marked with data-bh-async="true"
  document.addEventListener('submit', function (ev) {
    var form = ev.target;
    if (!form || !form.matches || !form.matches('form[data-bh-async="true"]')) return;
    ev.preventDefault();
    var pendingLabel = form.getAttribute('data-bh-pending-label') || 'Processing…';
    window.bhSubmitAsyncTask(form, {
      pendingLabel: pendingLabel,
      onComplete: function (task) {
        var evt = new CustomEvent('bh:async-complete', {
          bubbles: true,
          detail: { form: form, task: task },
        });
        form.dispatchEvent(evt);
      },
    });
  });
})();
