// BasketHunt Enterprise CMS - Local UI Interaction Layer (Alpine.js + HTMX)
(function () {
  function applyStoredTheme() {
    if (document.documentElement.classList.contains('bh-light-only')) {
      document.documentElement.classList.remove('dark');
      return;
    }
    try {
      var saved = localStorage.getItem('bh_theme');
      if (saved === 'dark') {
        document.documentElement.classList.add('dark');
      } else if (saved === 'light') {
        document.documentElement.classList.remove('dark');
      }
    } catch (e) {
      // Ignore storage errors inside restricted contexts
    }
  }
  applyStoredTheme();

  window.bhToggleTheme = function () {
    if (document.documentElement.classList.contains('bh-light-only')) return;
    var root = document.documentElement;
    var isDark = root.classList.toggle('dark');
    try {
      localStorage.setItem('bh_theme', isDark ? 'dark' : 'light');
    } catch (e) {
      // Ignore storage errors
    }
    window.dispatchEvent(new CustomEvent('bh-theme-change', { detail: { dark: isDark } }));
  };

  // Retry only when the server explicitly rejected the token before any writes.
  // Never replay installation after a network error or ambiguous response.
  async function installerPost(url, payload) {
    var meta = document.querySelector('meta[name="csrf-token"]');
    async function send(token) {
      return fetch(url, {
        method: 'POST', credentials: 'same-origin', redirect: 'error',
        headers: {'Content-Type':'application/json', 'Accept':'application/json', 'x-csrf-token':token},
        body: JSON.stringify(Object.assign({}, payload, {_csrf:token}))
      });
    }
    var response = await send(meta ? meta.content : '');
    if (response.status !== 403 || (await response.clone().json()).code !== 'INSTALL_CSRF') return response;
    var refresh = await fetch('/install/csrf', {cache:'no-store', credentials:'same-origin', redirect:'error'});
    if (!refresh.ok) return refresh;
    var token = (await refresh.json()).csrf;
    if (!token) return response;
    if (meta) meta.content = token;
    return send(token);
  }

  // Attach CSRF header globally on all HTMX requests
  document.addEventListener('htmx:configRequest', function (evt) {
    var meta = document.querySelector('meta[name="csrf-token"]');
    if (meta && meta.content) {
      evt.detail.headers['x-csrf-token'] = meta.content;
    }
  });

  // Combined Skeleton + 150ms Delayed Circular Preloader Controller
  var activeForegroundLoads = 0;
  var pendingHtmxRequests = new Set();
  function setContentBusy(busy) {
    var stage = document.querySelector('.bh-content-stage');
    if (stage) {
      if (busy) stage.setAttribute('aria-busy', 'true');
      else stage.removeAttribute('aria-busy');
    }
    var statusEl = document.getElementById('bh-loading-status');
    if (statusEl) {
      statusEl.textContent = busy ? 'Loading content…' : '';
    }
  }
  function showSkeleton() {
    if (!document.getElementById('bh-page-skeleton')) return;
    activeForegroundLoads += 1;
    setContentBusy(true);
    if (typeof window.__bhPreloaderStart === 'function') {
      window.__bhPreloaderStart();
    } else {
      document.documentElement.classList.add('bh-skel-active');
    }
  }
  function hideSkeleton(forceReset) {
    if (forceReset) {
      activeForegroundLoads = 0;
      pendingHtmxRequests.clear();
    } else {
      activeForegroundLoads = Math.max(0, activeForegroundLoads - 1);
    }
    if (activeForegroundLoads > 0) return;
    if (typeof window.__bhPreloaderStop === 'function') {
      window.__bhPreloaderStop();
    } else {
      document.documentElement.classList.remove('bh-skel-active');
      document.documentElement.classList.remove('bh-spinner-active');
    }
    setContentBusy(false);
  }
  function isSilentHtmxRequest(evt) {
    var elt = evt && evt.detail && evt.detail.elt ? evt.detail.elt : null;
    var path = evt && evt.detail && evt.detail.requestConfig ? String(evt.detail.requestConfig.path || '') : '';
    if (path.indexOf('/jobs/') !== -1 || path.indexOf('/health') !== -1 || path.indexOf('/livez') !== -1 || path.indexOf('/check') !== -1) {
      return true;
    }
    if (elt) {
      if (elt.hasAttribute('data-no-preloader')) return true;
      var trigger = elt.getAttribute('hx-trigger') || '';
      if (trigger.indexOf('every ') !== -1) return true;
      if (elt.hasAttribute('hx-indicator')) return true;
    }
    return false;
  }
  function getHtmxRequestKey(evt) {
    if (evt && evt.detail && evt.detail.xhr) return evt.detail.xhr;
    return evt ? evt.target : null;
  }
  function finalizeHtmxRequest(evt) {
    if (isSilentHtmxRequest(evt)) return;
    var reqKey = getHtmxRequestKey(evt);
    if (reqKey && pendingHtmxRequests.delete(reqKey)) {
      hideSkeleton(false);
    }
  }

  document.addEventListener('DOMContentLoaded', function () {
    if (activeForegroundLoads === 0) hideSkeleton(true);
  });
  window.addEventListener('pageshow', function () { hideSkeleton(true); });
  window.addEventListener('popstate', function () { hideSkeleton(true); });
  document.addEventListener('htmx:beforeRequest', function (evt) {
    if (isSilentHtmxRequest(evt)) return;
    var reqKey = getHtmxRequestKey(evt);
    if (reqKey && !pendingHtmxRequests.has(reqKey)) {
      pendingHtmxRequests.add(reqKey);
      showSkeleton();
    }
  });
  document.addEventListener('htmx:afterRequest', finalizeHtmxRequest);
  document.addEventListener('htmx:afterSettle', finalizeHtmxRequest);
  document.addEventListener('htmx:responseError', finalizeHtmxRequest);
  document.addEventListener('htmx:sendError', finalizeHtmxRequest);
  document.addEventListener('htmx:abort', finalizeHtmxRequest);
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a) return;
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (a.hasAttribute('data-no-preloader')) return;
    var href = a.getAttribute('href') || '';
    var target = a.getAttribute('target') || '';
    if (!href || href.charAt(0) === '#' || target === '_blank' || a.hasAttribute('download')) return;
    if (href.indexOf('/') === 0) {
      showSkeleton();
    }
  });

  function resolveGroupFromPath(path) {
    path = path || '/';
    if (path.startsWith('/admin') || path.startsWith('/app/')) return 'tenant';
    if (path === '/super-admin' || path === '/super-admin/') return 'core';
    var sub = path.startsWith('/super-admin/') ? path.slice('/super-admin'.length) : path;
    if (sub === '/modules' || sub.startsWith('/modules/')) return 'modules';
    if (sub.startsWith('/tenants') || sub.startsWith('/public')) return 'tenants';
    if (sub.startsWith('/themes') || sub.startsWith('/design')) return 'design';
    if (sub.startsWith('/security') || sub.startsWith('/profile')) return 'identity';
    if (sub.startsWith('/audit')) return 'telemetry';
    if (sub.startsWith('/media')) return 'services';
    if (sub.startsWith('/developer') || sub.startsWith('/operations') || sub.startsWith('/settings')) return 'ops';
    return 'core';
  }

  function resolveAdminGroupFromPath(pathname) {
    var p = String(pathname || '/').replace(/\/+$/, '') || '/';
    if (p === '/admin' || p === '/admin/dashboard' || p === '/admin/dashboard/settings') return '';
    // Check dynamic plugin groups registered in the DOM by routePrefix or child link match
    try {
      var groups = document.querySelectorAll('.bh-nav-group[data-group-key]');
      for (var i = 0; i < groups.length; i++) {
        var g = groups[i];
        var key = g.getAttribute('data-group-key') || '';
        var prefix = (g.getAttribute('data-route-prefix') || '').replace(/\/+$/, '');
        if (prefix && (p === prefix || p.startsWith(prefix + '/'))) return key;
        var links = g.querySelectorAll('a.bh-nav-link[href]');
        for (var j = 0; j < links.length; j++) {
          var href = (links[j].getAttribute('href') || '').split('?')[0].replace(/\/+$/, '');
          if (href && (p === href || p.startsWith(href + '/'))) return key;
        }
      }
    } catch (e) {}
    if (/^\/admin\/(users|branding|ip-security|audit|settings)(\/|$)/.test(p)) return 'tenant';
    return '';
  }

  function syncSidebarLinks(path) {
    try {
      var links = document.querySelectorAll('.bh-sidebar .bh-nav-link[href]');
      var best = null;
      var bestLen = -1;
      for (var i = 0; i < links.length; i++) {
        var href = links[i].getAttribute('href') || '';
        if (href && (path === href || (href !== '/' && path.startsWith(href + '/'))) && href.length > bestLen) {
          best = links[i];
          bestLen = href.length;
        }
      }
      if (best) {
        for (var j = 0; j < links.length; j++) links[j].classList.remove('active');
        best.classList.add('active');
      }
    } catch (e) {}
  }

  document.addEventListener('alpine:init', function () {
    if (!window.Alpine) return;

    window.Alpine.data('cmsShell', function () {
      var initialGroup = '';
      try {
        var shellEl = document.querySelector('.bh-shell[data-open-group]');
        if (shellEl && typeof shellEl.dataset.openGroup === 'string') {
          initialGroup = shellEl.dataset.openGroup;
        } else {
          var p0 = window.location.pathname || '/';
          initialGroup = p0.startsWith('/admin') || p0.startsWith('/app/')
            ? resolveAdminGroupFromPath(p0)
            : resolveGroupFromPath(p0);
        }
      } catch (e) {}

      var initialCollapsed = false;
      try {
        initialCollapsed = localStorage.getItem('bh_sidebar_collapsed') === '1';
      } catch (e) {}

      return {
        sidebarOpen: false,
        sidebarCollapsed: initialCollapsed,
        openGroup: initialGroup,
        orgMenuOpen: false,
        panelMenuOpen: false,
        appsMenuOpen: false,
        quickMenuOpen: false,
        accountDrawerOpen: false,
        appSearch: '',
        dark: document.documentElement.classList.contains('dark'),
        init: function () {
          var self = this;
          var sync = function () {
            var p = window.location.pathname || '/';
            self.openGroup = p.startsWith('/admin') || p.startsWith('/app/')
              ? resolveAdminGroupFromPath(p)
              : resolveGroupFromPath(p);
            syncSidebarLinks(p);
          };
          document.addEventListener('htmx:afterSettle', sync);
          document.addEventListener('htmx:pushedIntoHistory', sync);
          window.addEventListener('popstate', sync);
          self.$watch('sidebarCollapsed', function (val) {
            try {
              localStorage.setItem('bh_sidebar_collapsed', val ? '1' : '0');
            } catch (e) {}
          });
          window.addEventListener('bh-theme-change', function (e) {
            self.dark = Boolean(e.detail && e.detail.dark);
          });
          window.addEventListener('keydown', function (e) {
            if (e.key === 'Escape') {
              self.orgMenuOpen = false;
              self.panelMenuOpen = false;
              self.appsMenuOpen = false;
              self.quickMenuOpen = false;
              self.accountDrawerOpen = false;
            }
          });
        },
        toggleGroup: function (name) {
          this.openGroup = this.openGroup === name ? '' : name;
        },
        toggleTheme: function () {
          window.bhToggleTheme();
        }
      };
    });

    window.Alpine.data('bhDropzone', function () {
      function formatSize(bytes) {
        if (!bytes) return '';
        if (bytes < 1024) return bytes + ' B';
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
        return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
      }
      return {
        dragover: false,
        fileName: '',
        fileBase: '',
        fileExt: '',
        fileSize: '',
        previewUrl: '',
        pick: function () {
          if (this.$refs.fileInput) this.$refs.fileInput.click();
        },
        setFile: function (file) {
          if (!file) {
            this.fileName = '';
            this.fileBase = '';
            this.fileExt = '';
            this.fileSize = '';
            this.previewUrl = '';
            return;
          }
          var name = file.name || 'selected-file';
          var lastDot = name.lastIndexOf('.');
          if (lastDot > 0 && name.length - lastDot <= 12) {
            this.fileBase = name.slice(0, lastDot);
            this.fileExt = name.slice(lastDot);
          } else {
            this.fileBase = name;
            this.fileExt = '';
          }
          this.fileName = name;
          this.fileSize = formatSize(file.size || 0);
          if (file.type && file.type.indexOf('image/') === 0 && typeof FileReader !== 'undefined') {
            var self = this;
            var reader = new FileReader();
            reader.onload = function (ev) {
              self.previewUrl = ev.target && ev.target.result ? String(ev.target.result) : '';
            };
            reader.readAsDataURL(file);
          } else {
            this.previewUrl = '';
          }
        },
        onChange: function (e) {
          var files = e.target && e.target.files;
          this.setFile(files && files[0] ? files[0] : null);
        },
        onDrop: function (e) {
          this.dragover = false;
          var dt = e.dataTransfer;
          if (!dt || !dt.files || !dt.files[0]) return;
          if (this.$refs.fileInput) {
            try {
              this.$refs.fileInput.files = dt.files;
            } catch (err) {
              // Fallback for strict browsers
            }
          }
          this.setFile(dt.files[0]);
        },
        clearFile: function () {
          if (this.$refs.fileInput) this.$refs.fileInput.value = '';
          this.setFile(null);
        }
      };
    });

    window.Alpine.data('installerWizard', function (initialHasFailures, allowSqlitePreview) {
      var initialDriver = allowSqlitePreview ? 'sqlite' : 'mariadb';
      window.__bhInstallerDriver = initialDriver;
      return {
        step: 1,
        stepLabels: ['Requirements', 'Database', 'CMS', 'Organization', 'Admin', 'Update Key', 'Review', 'Complete'],
        hasFailures: Boolean(initialHasFailures),
        stepError: '',
        dbDriver: initialDriver,
        dbHost: '127.0.0.1',
        dbPort: 3306,
        dbName: 'baskethunt_cms',
        dbUser: '',
        dbPassword: '',
        dbPrefix: 'bh_',
        dbTls: false,
        siteName: 'BasketHunt Enterprise CMS',
        siteUrl: '',
        timezone: 'UTC',
        language: 'en',
        orgName: '',
        orgSlug: '',
        orgSlugEdited: false,
        orgEmail: '',
        orgCountry: 'United States',
        orgTimezone: 'UTC',
        orgLogoRef: '',
        orgPhone: '',
        orgWebsiteUrl: '',
        orgDescription: '',
        orgAddress: '',
        orgLanguage: 'en',
        orgCurrency: 'USD',
        operatingMode: 'single_tenant',
        adminName: '',
        adminEmail: '',
        adminPassword: '',
        adminPasswordConfirm: '',
        updateKeySkip: true,
        updateKeyName: '',
        updatePublicKey: '',
        updateKeyValidated: null,
        updateKeyValidationError: '',
        updateKeyConfirmed: false,
        validatingInstallKey: false,
        installing: false,
        installError: '',
        installDiagnostic: null,
        existingConflictDetected: false,
        allowExistingOverwrite: false,
        init: function () {
          var self = this;
          var el = self.$el;
          if (el && el.dataset && el.dataset.suggestedUrl) {
            self.siteUrl = el.dataset.suggestedUrl;
          }
          self.$watch('dbDriver', function (val) {
            window.__bhInstallerDriver = val;
            self.existingConflictDetected = false;
            self.allowExistingOverwrite = false;
            var box = document.getElementById('db-test-result');
            if (box) box.innerHTML = '';
          });
          self.$watch('dbPrefix', function () {
            self.existingConflictDetected = false;
            self.allowExistingOverwrite = false;
          });
          self.$watch('timezone', function (val) {
            self.orgTimezone = val;
          });
          self.$watch('language', function (val) {
            self.orgLanguage = val;
          });
        },
        onOrgNameInput: function () {
          if (this.orgSlugEdited) return;
          this.orgSlug = String(this.orgName || '')
            .toLowerCase()
            .trim()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 64);
        },
        goStep: function (n) {
          this.stepError = '';
          this.installError = '';
          this.installDiagnostic = null;
          this.existingConflictDetected = false;
          this.allowExistingOverwrite = false;
          this.step = n;
        },
        validateAndNext: function (currentStep, nextStep) {
          this.stepError = '';
          if (currentStep === 2 && this.dbDriver === 'mariadb') {
            if (!this.dbHost.trim() || !this.dbName.trim() || !this.dbUser.trim()) {
              this.stepError = 'Database host, database name, and username are required for MariaDB/MySQL.';
              return;
            }
          }
          if (currentStep === 3) {
            if (!this.siteName.trim() || !this.siteUrl.trim()) {
              this.stepError = 'Website name and URL are required.';
              return;
            }
          }
          if (currentStep === 4) {
            if (!this.orgName.trim() || this.orgName.trim().length < 2) {
              this.stepError = 'Organization name must be at least 2 characters.';
              return;
            }
            if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(this.orgSlug.trim())) {
              this.stepError = 'Organization slug must be 2-64 lowercase letters, numbers, or hyphens.';
              return;
            }
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(this.orgEmail.trim())) {
              this.stepError = 'Please enter a valid organization contact email address.';
              return;
            }
            if (!this.orgCountry.trim()) {
              this.stepError = 'Country is required.';
              return;
            }
          }
          if (currentStep === 5) {
            if (!this.adminName.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(this.adminEmail.trim())) {
              this.stepError = 'Please enter a valid Super Administrator name and email address.';
              return;
            }
            if (this.adminPassword.length < 10) {
              this.stepError = 'Password must be at least 10 characters.';
              return;
            }
            if (this.adminPassword !== this.adminPasswordConfirm) {
              this.stepError = 'Passwords do not match.';
              return;
            }
          }
          if (currentStep === 6 && !this.updateKeySkip) {
            if (!this.updatePublicKey.trim()) {
              this.stepError = 'Paste or upload an Ed25519 public key, or check "Skip for now".';
              return;
            }
            if (!this.updateKeyValidated || !this.updateKeyConfirmed) {
              this.stepError = 'Please validate the Ed25519 public key and confirm its SHA-256 fingerprint before continuing.';
              return;
            }
          }
          this.goStep(nextStep);
        },
        loadInstallKeyFile: function (e) {
          var self = this;
          var file = e.target.files && e.target.files[0];
          if (!file) return;
          var reader = new FileReader();
          reader.onload = function (ev) {
            self.updatePublicKey = String((ev.target && ev.target.result) || '').trim();
            self.updateKeyValidated = null;
            self.updateKeyValidationError = '';
            self.updateKeyConfirmed = false;
          };
          reader.readAsText(file);
        },
        validateInstallKey: function () {
          var self = this;
          self.validatingInstallKey = true;
          self.updateKeyValidated = null;
          self.updateKeyValidationError = '';
          installerPost('/install/validate-update-key', {public_key:self.updatePublicKey})
            .then(function (r) {
              return r.json().then(function (d) { return { ok: r.ok, d: d }; });
            })
            .then(function (res) {
              self.validatingInstallKey = false;
              if (!res.ok || !res.d.ok) {
                self.updateKeyValidationError = (res.d && res.d.error) || 'Public key validation failed.';
                return;
              }
              self.updateKeyValidated = res.d;
            })
            .catch(function () {
              self.validatingInstallKey = false;
              self.updateKeyValidationError = 'Network error validating public key.';
            });
        },
        submitInstall: function () {
          if (this.installing) return;
          var self = this;
          self.installError = '';
          self.installDiagnostic = null;

          self.installing = true;
          return installerPost('/install/execute', {
              db_driver: self.dbDriver || 'mariadb',
              db_host: self.dbHost,
              db_port: Number(self.dbPort),
              db_name: self.dbName,
              db_user: self.dbUser,
              db_password: self.dbPassword,
              db_prefix: self.dbPrefix,
              db_tls: self.dbTls,
              allowExistingOverwrite: Boolean(self.allowExistingOverwrite),
              site_name: self.siteName,
              site_url: self.siteUrl,
              timezone: self.timezone,
              language: self.language,
              org_name: self.orgName,
              org_slug: self.orgSlug,
              org_email: self.orgEmail,
              org_country: self.orgCountry,
              org_timezone: self.orgTimezone,
              org_logo_ref: self.orgLogoRef,
              org_phone: self.orgPhone,
              org_website_url: self.orgWebsiteUrl,
              org_description: self.orgDescription,
              org_address: self.orgAddress,
              org_language: self.orgLanguage,
              org_currency: self.orgCurrency,
              operating_mode: self.operatingMode,
              admin_name: self.adminName,
              admin_email: self.adminEmail,
              admin_password: self.adminPassword,
              admin_password_confirm: self.adminPasswordConfirm,
              update_key_skip: self.updateKeySkip,
              update_key_name: self.updateKeyName,
              update_public_key: self.updateKeySkip ? '' : self.updatePublicKey,
              update_key_confirm: self.updateKeyConfirmed
          })
            .then(function (r) {
              return r.json().then(function (data) {
                return { ok: r.ok, status: r.status, data: data };
              });
            })
            .then(function (res) {
              self.installing = false;
              if (!res.ok || !res.data.ok) {
                self.installError = (res.data && res.data.error) || 'Installation failed.';
                self.installDiagnostic = (res.data && res.data.diagnostic) || null;
                self.existingConflictDetected = Boolean(
                  res.status === 409 ||
                  (self.installDiagnostic && self.installDiagnostic.dbErrorCode === 'CONFLICT')
                );
                return;
              }
              self.step = 8;
            })
            .catch(function (err) {
              self.installing = false;
              self.installError = err && err.message ? err.message : 'Network error during installation.';
              self.installDiagnostic = null;
            });
        }
      };
    });

    window.Alpine.data('updateCenter', function () {
      var initialTab = 'overview';
      try {
        var qs = new URLSearchParams(window.location.search).get('tab');
        var hash = (window.location.hash || '').replace(/^#/, '');
        var cand = qs || hash;
        if (cand === 'install') cand = 'overview';
        if (cand === 'upload') cand = 'manual';
        if (cand === 'recovery') cand = 'diagnostics';
        if (cand === 'overview' || cand === 'history' || cand === 'manual' || cand === 'diagnostics') initialTab = cand;
      } catch (err) {}
      return {
        activeTab: initialTab,
        init: function () {
          this.$watch('activeTab', function (val) {
            try {
              var u = new URL(window.location.href);
              u.searchParams.set('tab', val);
              window.history.replaceState({}, '', u.toString());
            } catch (err) {}
          });
        },
        dragover: false,
        selectedFile: '',
        uploading: false,
        howUpdatesWorkOpen: false,
        gitAuthModalOpen: false,
        scheduleModalOpen: false,
        activateGitModalOpen: false,
        activateReleaseId: '',
        rollbackGitModalOpen: false,
        rollbackGitReleaseId: '',
        releaseNotesModalOpen: false,
        releaseNotesTitle: '',
        releaseNotesContent: '',
        rollbackModalOpen: false,
        rollbackBackupId: '',
        rollbackVersion: '',
        onFileChange: function (e) {
          var files = e.target.files;
          this.selectedFile = files && files[0] ? files[0].name : '';
        },
        onDrop: function (e) {
          this.dragover = false;
          var dt = e.dataTransfer;
          if (!dt || !dt.files || !dt.files[0]) return;
          var input = this.$refs.zipInput;
          if (input) {
            input.files = dt.files;
            this.selectedFile = dt.files[0].name;
          }
        },
        openRollback: function (backupId, version) {
          this.rollbackBackupId = backupId;
          this.rollbackVersion = version;
          this.rollbackModalOpen = true;
        },
        closeRollback: function () {
          this.rollbackModalOpen = false;
          this.rollbackBackupId = '';
          this.rollbackVersion = '';
        },
        openActivateGit: function (releaseId) {
          this.activateReleaseId = releaseId;
          this.activateGitModalOpen = true;
        },
        openRollbackGit: function (releaseId) {
          this.rollbackGitReleaseId = releaseId;
          this.rollbackGitModalOpen = true;
        },
        openReleaseNotes: function (title, content) {
          this.releaseNotesTitle = title;
          this.releaseNotesContent = content;
          this.releaseNotesModalOpen = true;
        }
      };
    });

    window.Alpine.data('updateSecurityManager', function () {
      return {
        keyName: '',
        keyDescription: '',
        publicKey: '',
        confirmTrust: false,
        validating: false,
        validated: null,
        validationError: '',
        viewModalOpen: false,
        viewKeyName: '',
        viewKeyPem: '',
        rotateModalOpen: false,
        rotateKeyId: '',
        rotateKeyName: '',
        revokeModalOpen: false,
        revokeKeyId: '',
        revokeKeyName: '',
        revokeIsLast: false,
        loadKeyFile: function (e) {
          var self = this;
          var file = e.target.files && e.target.files[0];
          if (!file) return;
          var reader = new FileReader();
          reader.onload = function (ev) {
            self.publicKey = String((ev.target && ev.target.result) || '').trim();
            self.validated = null;
            self.validationError = '';
            if (!self.keyName) {
              self.keyName = file.name.replace(/\.(pem|pub)$/i, '');
            }
          };
          reader.readAsText(file);
        },
        validateKey: function (csrf) {
          var self = this;
          self.validating = true;
          self.validated = null;
          self.validationError = '';
          fetch('/super-admin/settings/update-security/validate', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-csrf-token': csrf,
              'Accept': 'application/json'
            },
            body: JSON.stringify({ _csrf: csrf, public_key: self.publicKey })
          })
            .then(function (r) {
              return r.json().then(function (d) { return { ok: r.ok, d: d }; });
            })
            .then(function (res) {
              self.validating = false;
              if (!res.ok || !res.d.ok) {
                self.validationError = (res.d && res.d.error) || 'Key validation failed.';
                return;
              }
              self.validated = res.d;
            })
            .catch(function () {
              self.validating = false;
              self.validationError = 'Network error while validating key.';
            });
        },
        onSubmitAdd: function (e) {
          if (!this.publicKey.trim()) {
            e.preventDefault();
            this.validationError = 'Please paste or upload an Ed25519 public key.';
            return false;
          }
          return true;
        },
        resetAddForm: function () {
          this.keyName = '';
          this.keyDescription = '';
          this.publicKey = '';
          this.confirmTrust = false;
          this.validated = null;
          this.validationError = '';
        },
        openViewPem: function (name, pem) {
          this.viewKeyName = name;
          this.viewKeyPem = pem;
          this.viewModalOpen = true;
        },
        openRotate: function (keyId, name) {
          this.rotateKeyId = keyId;
          this.rotateKeyName = name;
          this.rotateModalOpen = true;
        },
        openRevoke: function (keyId, name, isLast) {
          this.revokeKeyId = keyId;
          this.revokeKeyName = name;
          this.revokeIsLast = Boolean(isLast);
          this.revokeModalOpen = true;
        },
        copyText: function (text) {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).catch(function () {});
          }
        }
      };
    });

    window.Alpine.data('bhMediaPicker', function (mediaBasePath, redirectTo) {
      return {
        open: false,
        slot: 'header_logo',
        slotLabel: 'Header Logo',
        loading: false,
        error: '',
        search: '',
        items: [],
        openFor: function (slot, slotLabel) {
          this.slot = slot;
          this.slotLabel = slotLabel || slot;
          this.open = true;
          this.error = '';
          this.loadItems();
        },
        close: function () {
          this.open = false;
        },
        loadItems: function () {
          var self = this;
          self.loading = true;
          self.error = '';
          fetch('/media/picker', { headers: { Accept: 'application/json' } })
            .then(function (r) {
              return r.json().then(function (d) { return { ok: r.ok, d: d }; });
            })
            .then(function (res) {
              self.loading = false;
              if (!res.ok || !res.d.ok) {
                self.error = (res.d && res.d.error) || 'Failed to load Media Library items.';
                return;
              }
              self.items = res.d.items || [];
            })
            .catch(function () {
              self.loading = false;
              self.error = 'Network error loading Media Library.';
            });
        },
        filteredItems: function () {
          var q = (this.search || '').trim().toLowerCase();
          if (!q) return this.items;
          return this.items.filter(function (i) {
            return (i.title || '').toLowerCase().indexOf(q) !== -1 || (i.original_name || '').toLowerCase().indexOf(q) !== -1;
          });
        },
        actionFor: function (fileId) {
          return (mediaBasePath || '/media') + '/' + encodeURIComponent(fileId) + '/use-branding';
        },
        redirectTo: redirectTo || '/design'
      };
    });
  });
})();

/* Strict-CSP delegated UI handlers (no inline event attributes required) */
(function () {
  document.addEventListener('error', function (ev) {
    var t = ev.target;
    if (t && t.tagName === 'IMG' && t.dataset && t.dataset.fallbackSrc && !t.dataset.fallbackApplied) {
      t.dataset.fallbackApplied = '1';
      t.src = t.dataset.fallbackSrc;
    }
  }, true);

  document.addEventListener('change', function (ev) {
    var t = ev.target;
    if (t && t.dataset && t.dataset.autoSubmit === 'true' && t.form) {
      t.form.submit();
    }
  });

  // Centralized accessible confirmation dialog (replaces native window.confirm)
  var bhConfirmActive = false;
  function showBhConfirmDialog(form, message, title, confirmLabel, onConfirm) {
    if (bhConfirmActive) return;
    bhConfirmActive = true;
    var triggerEl = document.activeElement;

    var overlay = document.createElement('div');
    overlay.className = 'bh-confirm-backdrop';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-labelledby', 'bh-confirm-title');

    var card = document.createElement('div');
    card.className = 'bh-confirm-dialog';

    var h = document.createElement('h3');
    h.id = 'bh-confirm-title';
    h.className = 'bh-confirm-title';
    h.textContent = title || 'Confirm Destructive Action';

    var p = document.createElement('p');
    p.className = 'bh-confirm-body';
    p.textContent = message || 'Are you sure you want to proceed? This action may be irreversible.';

    var actions = document.createElement('div');
    actions.className = 'bh-confirm-actions';

    var cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'bh-btn bh-btn-secondary bh-btn-sm';
    cancelBtn.textContent = 'Cancel';

    var okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'bh-btn bh-btn-danger bh-btn-sm';
    okBtn.textContent = confirmLabel || 'Confirm';

    actions.appendChild(cancelBtn);
    actions.appendChild(okBtn);
    card.appendChild(h);
    card.appendChild(p);
    card.appendChild(actions);
    overlay.appendChild(card);
    document.body.appendChild(overlay);

    var closed = false;
    function cleanup() {
      if (closed) return;
      closed = true;
      bhConfirmActive = false;
      document.removeEventListener('keydown', onKeyDown, true);
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      if (triggerEl && typeof triggerEl.focus === 'function') {
        try { triggerEl.focus(); } catch (err) {}
      }
    }

    function onKeyDown(ev) {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        cleanup();
      } else if (ev.key === 'Tab') {
        var focusable = [cancelBtn, okBtn];
        var idx = focusable.indexOf(document.activeElement);
        if (ev.shiftKey) {
          ev.preventDefault();
          focusable[idx <= 0 ? focusable.length - 1 : idx - 1].focus();
        } else {
          ev.preventDefault();
          focusable[(idx + 1) % focusable.length].focus();
        }
      }
    }

    cancelBtn.addEventListener('click', cleanup);
    overlay.addEventListener('click', function (ev) {
      if (ev.target === overlay) cleanup();
    });
    okBtn.addEventListener('click', function () {
      if (okBtn.disabled) return;
      okBtn.disabled = true;
      cleanup();
      onConfirm();
    });

    document.addEventListener('keydown', onKeyDown, true);
    // Default keyboard focus to safe Cancel button
    cancelBtn.focus();
  }

  document.addEventListener('submit', function (ev) {
    var t = ev.target;
    if (t && t.dataset && t.dataset.confirm && t.dataset.confirmBypass !== '1') {
      ev.preventDefault();
      var submitter = ev.submitter || null;
      showBhConfirmDialog(
        t,
        t.dataset.confirm,
        t.dataset.confirmTitle || 'Confirm Action',
        t.dataset.confirmLabel || 'Confirm',
        function () {
          t.dataset.confirmBypass = '1';
          if (typeof t.requestSubmit === 'function' && submitter) {
            t.requestSubmit(submitter);
          } else {
            t.submit();
          }
        }
      );
    }
  });

  document.addEventListener('click', function (ev) {
    var el = ev.target && ev.target.closest ? ev.target.closest('[data-action]') : null;
    if (!el) return;
    var action = el.dataset.action;
    if (action === 'reload') window.location.reload();
    else if (action === 'asset-diag-run' && typeof window.runBhAssetDeliveryCheck === 'function') {
      window.runBhAssetDeliveryCheck();
    }
  });

  // Accessible Show/Hide toggle for password and secret inputs (CSP-compliant, never prepopulates secrets)
  function enhanceSecretInputs(root) {
    var scope = root && typeof root.querySelectorAll === 'function' ? root : (typeof document !== 'undefined' && document ? document : null);
    if (!scope || typeof scope.querySelectorAll !== 'function') return;
    var inputs = scope.querySelectorAll('input[type="password"]');
    for (var i = 0; i < inputs.length; i++) {
      var input = inputs[i];
      if (!input || input.dataset.secretToggleReady === '1' || input.dataset.noSecretToggle === 'true') continue;
      if (input.closest && input.closest('.bh-secret-wrap')) continue;
      var parent = input.parentNode;
      if (!parent) continue;
      input.dataset.secretToggleReady = '1';

      var wrap = document.createElement('div');
      wrap.className = 'bh-secret-wrap';
      parent.insertBefore(wrap, input);
      wrap.appendChild(input);

      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'bh-secret-toggle';
      btn.setAttribute('aria-label', 'Show secret');
      btn.setAttribute('aria-pressed', 'false');
      btn.textContent = 'Show';
      (function (target, toggleBtn) {
        toggleBtn.addEventListener('click', function (e) {
          e.preventDefault();
          var showing = target.type === 'text';
          target.type = showing ? 'password' : 'text';
          toggleBtn.setAttribute('aria-pressed', showing ? 'false' : 'true');
          toggleBtn.setAttribute('aria-label', showing ? 'Show secret' : 'Hide secret');
          toggleBtn.textContent = showing ? 'Show' : 'Hide';
        });
      })(input, btn);
      wrap.appendChild(btn);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { enhanceSecretInputs(document); });
  } else {
    enhanceSecretInputs(document);
  }
  document.addEventListener('htmx:afterSwap', function (ev) {
    enhanceSecretInputs((ev && ev.detail && ev.detail.elt) || document);
  });
})();
