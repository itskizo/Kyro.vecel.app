import {
  createIcons,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  Command,
  Copy,
  CornerLeftUp,
  Database,
  Download,
  ExternalLink,
  Eye,
  FileArchive,
  FileCode,
  FilePlus,
  Folder,
  FolderCode,
  FolderUp,
  GitBranch,
  GitBranchPlus,
  Hammer,
  LogOut,
  MoreHorizontal,
  MoreVertical,
  Package,
  PackagePlus,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  Smartphone,
  Terminal,
  Trash2,
  Upload,
  WrapText,
  Wrench,
  X,
} from 'lucide';

const ICON_SET = {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  Command,
  Copy,
  CornerLeftUp,
  Database,
  Download,
  ExternalLink,
  Eye,
  FileArchive,
  FileCode,
  FilePlus,
  Folder,
  FolderCode,
  FolderUp,
  GitBranch,
  GitBranchPlus,
  Hammer,
  LogOut,
  MoreHorizontal,
  MoreVertical,
  Package,
  PackagePlus,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Save,
  Search,
  Smartphone,
  Terminal,
  Trash2,
  Upload,
  WrapText,
  Wrench,
  X,
};

export const $ = (id) => document.getElementById(id);

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function hydrateIcons() {
  createIcons({ icons: ICON_SET });
}

export function toast(message, type = 'info') {
  const styles = {
    ok: 'border-accent text-zinc-100',
    err: 'border-red-600 text-red-100',
    warn: 'border-amber-600 text-amber-100',
    info: 'border-line text-zinc-100',
  };
  const dotColors = {
    ok: 'bg-accent',
    err: 'bg-red-500',
    warn: 'bg-amber-500',
    info: 'bg-zinc-400',
  };
  const stack = $('toastStack');
  if (!stack) return;
  const el = document.createElement('div');
  el.className = `pointer-events-auto bg-panel border ${styles[type] || styles.info} rounded-xl px-3.5 py-3 text-xs flex items-center gap-2.5 transition-opacity duration-200`;
  el.innerHTML = `<span class="w-2 h-2 rounded-full shrink-0 ${dotColors[type] || dotColors.info}"></span><span class="leading-snug">${escapeHtml(message)}</span>`;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    setTimeout(() => el.remove(), 220);
  }, 3600);
}

export function openModal({ title, bodyHtml, footerButtons = [] }) {
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = bodyHtml;
  const footer = $('modalFooter');
  footer.innerHTML = '';
  if (footerButtons.length) {
    footer.classList.remove('hidden');
    footerButtons.forEach((btn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className =
        btn.className ||
        'min-h-[44px] px-4 rounded-xl bg-elevated border border-line text-sm font-medium text-zinc-100 hover:bg-zinc-800 transition';
      b.textContent = btn.label;
      b.addEventListener('click', () => btn.onClick && btn.onClick());
      footer.appendChild(b);
    });
  } else {
    footer.classList.add('hidden');
  }
  $('modalBackdrop').classList.remove('hidden');
  hydrateIcons();
}

export function closeModal() {
  $('modalBackdrop').classList.add('hidden');
}

export function initModalChrome() {
  $('modalCloseBtn').addEventListener('click', closeModal);
  $('modalBackdrop').addEventListener('click', (e) => {
    if (e.target === $('modalBackdrop')) closeModal();
  });
}

export function confirmUnsavedDiscard(actionLabel = 'continue') {
  return new Promise((resolve) => {
    openModal({
      title: 'Unsaved Changes',
      bodyHtml: `<p class="text-sm text-zinc-300 leading-relaxed">You have unsaved edits in the current file. If you ${escapeHtml(actionLabel)}, those changes will be lost.</p>`,
      footerButtons: [
        {
          label: 'Stay & Keep Edits',
          onClick: () => {
            closeModal();
            resolve(false);
          },
        },
        {
          label: 'Discard Changes',
          className:
            'min-h-[44px] px-4 rounded-xl bg-red-950 border border-red-700 text-red-100 text-sm font-semibold hover:bg-red-900 transition',
          onClick: () => {
            closeModal();
            resolve(true);
          },
        },
      ],
    });
  });
}

export function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}
