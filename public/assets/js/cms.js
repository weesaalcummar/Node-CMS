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

  // Attach CSRF header globally on all HTMX requests
  document.addEventListener('htmx:configRequest', function (evt) {
    var meta = document.querySelector('meta[name="csrf-token"]');
    if (meta && meta.content) {
      evt.detail.headers['x-csrf-token'] = meta.content;
    }
  });

  // Skeleton-Based Preloader Controller
  var skelTimer = null;
  function showSkeleton() {
    if (!document.getElementById('bh-page-skeleton')) return;
    document.documentElement.classList.add('bh-skel-active');
    if (skelTimer) clearTimeout(skelTimer);
    skelTimer = setTimeout(hideSkeleton, 1800);
  }
  function hideSkeleton() {
    if (skelTimer) {
      clearTimeout(skelTimer);
      skelTimer = null;
    }
    document.documentElement.classList.remove('bh-skel-active');
  }

  document.addEventListener('DOMContentLoaded', function () {
    setTimeout(hideSkeleton, 140);
  });
  window.addEventListener('pageshow', hideSkeleton);
  document.addEventListener('htmx:beforeRequest', showSkeleton);
  document.addEventListener('htmx:afterRequest', hideSkeleton);
  document.addEventListener('htmx:afterSettle', hideSkeleton);
  document.addEventListener('htmx:responseError', hideSkeleton);
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a) return;
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var href = a.getAttribute('href') || '';
    var target = a.getAttribute('target') || '';
    if (!href || href.charAt(0) === '#' || target === '_blank' || a.hasAttribute('download')) return;
    if (href.indexOf('/') === 0) {
      showSkeleton();
    }
  });

  document.addEventListener('alpine:init', function () {
    if (!window.Alpine) return;

    window.Alpine.data('cmsShell', function () {
      var initialGroup = 'core';
      try {
        var path = window.location.pathname || '/';
        if (path.startsWith('/tenants') || path.startsWith('/public')) initialGroup = 'tenants';
        else if (path.startsWith('/themes') || path.startsWith('/design')) initialGroup = 'design';
        else if (path.startsWith('/security') || path.startsWith('/modules/identity') || path.startsWith('/modules/ip-security') || path.startsWith('/profile')) initialGroup = 'identity';
        else if (path.startsWith('/modules/search') || path.startsWith('/modules/analytics') || path.startsWith('/modules/quota') || path.startsWith('/audit')) initialGroup = 'telemetry';
        else if (path.startsWith('/media') || path.startsWith('/modules/storage') || path.startsWith('/modules/media') || path.startsWith('/modules/communication') || path.startsWith('/modules/tenants')) initialGroup = 'services';
        else if (path.startsWith('/developer') || path.startsWith('/operations') || path.startsWith('/settings')) initialGroup = 'ops';
        else if (path.startsWith('/tenant')) initialGroup = 'tenant';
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
        fileSize: '',
        previewUrl: '',
        pick: function () {
          if (this.$refs.fileInput) this.$refs.fileInput.click();
        },
        setFile: function (file) {
          if (!file) {
            this.fileName = '';
            this.fileSize = '';
            this.previewUrl = '';
            return;
          }
          this.fileName = file.name || 'selected-file';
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
        hasFailures: Boolean(initialHasFailures),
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
        adminName: '',
        adminEmail: '',
        adminPassword: '',
        adminPasswordConfirm: '',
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
        },
        goStep: function (n) {
          this.installError = '';
          this.installDiagnostic = null;
          this.existingConflictDetected = false;
          this.allowExistingOverwrite = false;
          this.step = n;
        },
        submitInstall: function () {
          var self = this;
          self.installError = '';
          self.installDiagnostic = null;

          if (!self.siteName.trim() || !self.siteUrl.trim()) {
            self.installError = 'Please enter a website name and URL.';
            return;
          }
          if (!self.adminName.trim() || !self.adminEmail.trim()) {
            self.installError = 'Please enter the administrator full name and email address.';
            return;
          }
          if (self.adminPassword !== self.adminPasswordConfirm) {
            self.installError = 'Passwords do not match.';
            return;
          }

          self.installing = true;
          var csrfMeta = document.querySelector('meta[name="csrf-token"]');
          var csrf = csrfMeta ? csrfMeta.content : '';

          fetch('/install/execute', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-csrf-token': csrf,
              'Accept': 'application/json'
            },
            body: JSON.stringify({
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
              admin_name: self.adminName,
              admin_email: self.adminEmail,
              admin_password: self.adminPassword,
              admin_password_confirm: self.adminPasswordConfirm
            })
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
              self.step = 4;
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
      return {
        activeTab: 'install',
        dragover: false,
        selectedFile: '',
        uploading: false,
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
