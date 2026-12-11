// 产品介绍页通用渲染脚本：按所在目录名从 ../../version.json 取对应产品
(function () {
    const parts = location.pathname.split('/').filter(Boolean);
    const key = decodeURIComponent(parts[parts.length - 1] || '');
    const app = document.getElementById('app');
    const crumb = document.getElementById('crumb');

    function el(tag, cls, text) {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text != null) n.textContent = text;
        return n;
    }

    function fmtSize(bytes) {
        const n = Number(bytes);
        if (!isFinite(n) || n <= 0) return '未知';
        const units = ['B', 'KB', 'MB', 'GB'];
        let i = 0, v = n;
        while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
        return (i === 0 ? v : v.toFixed(1)) + ' ' + units[i];
    }

    function fmtTime(iso) {
        if (!iso) return '未知';
        const d = new Date(iso);
        if (isNaN(d.getTime())) return String(iso);
        const p = (x) => String(x).padStart(2, '0');
        return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
            p(d.getHours()) + ':' + p(d.getMinutes());
    }

    function toast(text) {
        const t = document.getElementById('toast');
        t.textContent = text;
        t.classList.add('show');
        clearTimeout(toast.timer);
        toast.timer = setTimeout(() => t.classList.remove('show'), 1400);
    }

    function copyText(text) {
        const fallback = () => {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            let ok = false;
            try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
            ta.remove();
            toast(ok ? '已复制' : '复制失败，请手动选择');
        };
        if (navigator.clipboard && window.isSecureContext) {
            navigator.clipboard.writeText(text).then(() => toast('已复制'), fallback);
        } else {
            fallback();
        }
    }

    async function fileExists(file) {
        if (!file) return false;
        try {
            const r = await fetch('../../' + file, { method: 'HEAD', cache: 'no-store' });
            return r.ok;
        } catch (e) {
            return false;
        }
    }

    function overviewCard(info, exists) {
        const card = el('section', 'card');
        const name = info.name || key;

        const h1 = el('h1');
        h1.appendChild(document.createTextNode(name));
        h1.appendChild(el('span', 'badge', 'v' + (info.version || '?')));
        if (!exists) h1.appendChild(el('span', 'badge warn', '文件缺失'));
        card.appendChild(h1);

        if (info.description) card.appendChild(el('p', 'lead', info.description));

        if (Array.isArray(info.features) && info.features.length) {
            card.appendChild(el('h2', null, '主要功能'));
            const ul = el('ul', 'features');
            info.features.forEach((f) => ul.appendChild(el('li', null, f)));
            card.appendChild(ul);
        }

        if (info.install) {
            const box = el('div', 'install');
            box.appendChild(el('code', null, info.install));
            card.appendChild(box);
        }

        const actions = el('div', 'actions');
        const dl = el('a', 'btn primary', exists ? '下载 ' + (info.file || '') : '文件暂不可用');
        if (exists) {
            dl.href = '../../' + info.file;
            dl.setAttribute('download', '');
        } else {
            dl.style.opacity = '0.5';
            dl.style.pointerEvents = 'none';
        }
        actions.appendChild(dl);

        const back = el('a', 'btn', '返回产品列表');
        back.href = '../';
        actions.appendChild(back);

        if (info.sha256) {
            const cp = el('button', 'btn', '复制 SHA-256');
            cp.type = 'button';
            cp.addEventListener('click', () => copyText(info.sha256));
            actions.appendChild(cp);
        }
        card.appendChild(actions);
        return card;
    }

    function metaCard(info) {
        const card = el('section', 'card');
        card.appendChild(el('h2', null, '文件信息'));

        const table = el('table');
        const rows = [
            ['文件名', el('code', null, info.file || '未知')],
            ['版本', info.version || '未知'],
            ['构建时间', fmtTime(info.builtAt)],
            ['文件大小', fmtSize(info.size)]
        ];

        rows.forEach(([k, v]) => {
            const tr = el('tr');
            tr.appendChild(el('th', null, k));
            const td = el('td');
            td.appendChild(typeof v === 'string' ? document.createTextNode(v) : v);
            tr.appendChild(td);
            table.appendChild(tr);
        });

        if (info.sha256) {
            const tr = el('tr');
            tr.appendChild(el('th', null, 'SHA-256'));
            const td = el('td');
            const sha = el('span', 'sha', info.sha256);
            sha.title = '点击复制';
            sha.addEventListener('click', () => copyText(info.sha256));
            td.appendChild(sha);
            tr.appendChild(td);
            table.appendChild(tr);
        }

        card.appendChild(table);
        return card;
    }

    async function main() {
        app.innerHTML = '';
        if (crumb) {
            const back = el('a', null, '产品列表');
            back.href = '../';
            crumb.appendChild(back);
            crumb.appendChild(document.createTextNode(' / ' + (key || '产品介绍')));
        }

        let info;
        try {
            const res = await fetch('../../version.json', { cache: 'no-store' });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            const data = await res.json();
            info = data[key];
        } catch (e) {
            app.appendChild(el('p', 'err', '读取 version.json 失败：' + e.message));
            return;
        }

        if (!info) {
            document.title = '产品不存在 - Leo_hele';
            app.appendChild(el('p', 'err', 'version.json 里没有这个产品：' + key));
            return;
        }

        document.title = (info.name || key) + ' - Leo_hele 产品';
        const exists = await fileExists(info.file);
        app.appendChild(overviewCard(info, exists));
        app.appendChild(metaCard(info));
    }

    main();
})();
