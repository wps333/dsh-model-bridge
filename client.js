window.__ModuleLoader__.load({
  id: 'dsh-model-bridge',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useMemo, useCallback } = React;

    const STATE_URL = '/plugins/dsh-model-bridge/state';
    const SAVE_URL = '/plugins/dsh-model-bridge/config';

    /* ----------------------------- 样式 ----------------------------- */

    const S = {
      wrap: { display: 'flex', flexDirection: 'column', gap: 18, padding: '4px 0' },
      header: { display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' },
      title: { fontSize: 14, fontWeight: 600, margin: 0 },
      muted: { fontSize: 12, opacity: 0.66, margin: 0 },
      section: { display: 'flex', flexDirection: 'column', gap: 8 },
      sectionTitle: { fontSize: 13, fontWeight: 600, margin: 0 },
      row: { display: 'flex', alignItems: 'center', gap: 8 },
      field: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 },
      label: { fontSize: 12, fontWeight: 500, opacity: 0.82 },
      hint: { fontSize: 11, opacity: 0.58, margin: 0, lineHeight: 1.5 },
      input: {
        fontSize: 13, padding: '6px 8px', borderRadius: 6,
        border: '1px solid rgba(127,127,127,0.34)',
        background: 'transparent', color: 'inherit', fontFamily: 'inherit',
      },
      select: {
        fontSize: 13, padding: '6px 8px', borderRadius: 6,
        border: '1px solid rgba(127,127,127,0.34)',
        background: 'transparent', color: 'inherit', fontFamily: 'inherit',
      },
      providerBox: {
        border: '1px solid rgba(127,127,127,0.25)', borderRadius: 8,
        padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 6,
      },
      providerHead: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, fontWeight: 600 },
      modelGrid: {
        display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))',
        gap: '4px 10px', marginTop: 2,
      },
      modelRow: {
        display: 'flex', alignItems: 'center', gap: 6, fontSize: 12,
        padding: '2px 4px', borderRadius: 4, cursor: 'pointer',
      },
      modelName: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      id: { fontSize: 11, opacity: 0.5, fontFamily: 'monospace' },
      bar: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
      btn: {
        fontSize: 13, padding: '6px 14px', borderRadius: 6,
        border: '1px solid rgba(127,127,127,0.4)', background: 'transparent',
        color: 'inherit', cursor: 'pointer', fontFamily: 'inherit',
      },
      btnPrimary: {
        fontSize: 13, padding: '6px 14px', borderRadius: 6, border: 'none',
        background: '#247bbf', color: '#fff', cursor: 'pointer', fontFamily: 'inherit',
      },
      btnDisabled: { opacity: 0.45, cursor: 'not-allowed' },
      tag: {
        fontSize: 11, padding: '1px 6px', borderRadius: 999,
        background: 'rgba(127,127,127,0.16)', opacity: 0.8,
      },
      msg: { fontSize: 12, padding: '7px 10px', borderRadius: 6, lineHeight: 1.5 },
      ok: { background: 'rgba(38,150,80,0.14)', color: '#2e9457' },
      err: { background: 'rgba(200,60,60,0.14)', color: '#c54545' },
    };

    /* ----------------------------- 工具 ----------------------------- */

    /** 按 <provider>/<model> 归一，界面内部一律用这个键。 */
    const keyOf = (provider, model) => `${provider}/${model}`;

    async function getState() {
      const res = await fetch(STATE_URL, {
        method: 'GET',
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      });
      if (!res.ok) throw new Error(`读取配置失败（HTTP ${res.status}）`);
      return res.json();
    }

    async function postConfig(payload) {
      const res = await fetch(SAVE_URL, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      let body;
      try {
        body = await res.json();
      } catch {
        throw new Error(`保存失败（HTTP ${res.status}，响应不是 JSON）`);
      }
      if (!res.ok || body?.ok !== true) {
        throw new Error(body?.error ?? `保存失败（HTTP ${res.status}）`);
      }
      return body;
    }

    /* ----------------------------- 组件 ----------------------------- */

    function Message({ kind, children }) {
      if (children === null || children === undefined) return null;
      return h('div', { style: { ...S.msg, ...(kind === 'ok' ? S.ok : S.err) } }, children);
    }

    function Field({ label, hint, children }) {
      return h('div', { style: S.field },
        h('span', { style: S.label }, label),
        children,
        hint ? h('p', { style: S.hint }, hint) : null,
      );
    }

    function ModelPicker({ state, selection, toggle, toggleProvider }) {
      return h('div', { style: S.section },
        h('p', { style: S.sectionTitle }, '暴露哪些模型'),
        h('p', { style: S.hint },
          `全部 ${state.totalCount} 个，当前暴露 ${state.exposedCount} 个。勾选 = 通过网关对外开放；不勾选则该模型不出现在 /v1/models 里。`),
        state.providers.map((provider) => {
          const models = provider.models ?? [];
          const checked = models.filter((m) => selection.has(keyOf(provider.id, m.model))).length;
          const all = models.length > 0 && checked === models.length;
          return h('div', { key: provider.id, style: S.providerBox },
            h('div', { style: S.providerHead },
              h('input', {
                type: 'checkbox',
                checked: all,
                ref: (el) => { if (el) el.indeterminate = checked > 0 && !all; },
                onChange: () => toggleProvider(provider.id, models, !all),
                'aria-label': `切换 ${provider.id} 全部模型`,
              }),
              h('span', null, provider.id),
              h('span', { style: S.tag }, `${checked}/${models.length}`),
              provider.error
                ? h('span', { style: { ...S.tag, ...S.err } }, '读取失败')
                : null,
            ),
            provider.error
              ? h('p', { style: S.hint }, provider.error)
              : h('div', { style: S.modelGrid },
                  models.map((m) => {
                    const k = keyOf(provider.id, m.model);
                    return h('label', {
                      key: k,
                      style: { ...S.modelRow, opacity: selection.has(k) ? 1 : 0.62 },
                      title: k,
                    },
                      h('input', {
                        type: 'checkbox',
                        checked: selection.has(k),
                        onChange: () => toggle(k),
                      }),
                      h('span', { style: S.modelName }, m.name),
                      m.name !== m.model ? h('span', { style: S.id }, m.model) : null,
                    );
                  }),
                ),
          );
        }),
      );
    }

    function ConfigPanel(props) {
      const { view } = props;

      const [state, setState] = useState(null);
      const [loadError, setLoadError] = useState(null);
      const [busy, setBusy] = useState(false);
      const [feedback, setFeedback] = useState(null);

      // 表单草稿。selection 是「<provider>/<model>」的集合，等价于 allowModels；
      // 当它覆盖某个 provider 的全部模型时，保存时会折叠成 allowProviders 里的一项。
      const [selection, setSelection] = useState(() => new Set());
      const [defaultEffort, setDefaultEffort] = useState('');
      const [port, setPort] = useState('8394');
      const [groupPrefix, setGroupPrefix] = useState('dsh');
      const [apiKey, setApiKey] = useState('');
      const [showKey, setShowKey] = useState(false);

      const load = useCallback(async () => {
        setLoadError(null);
        try {
          const next = await getState();
          setState(next);
          // 把当前生效的 allowProviders / allowModels 还原成勾选状态。
          const set = new Set();
          const providerAllowed = new Set(next.config.allowProviders ?? []);
          const modelAllowed = new Set(next.config.allowModels ?? []);
          const unrestricted = providerAllowed.size === 0 && modelAllowed.size === 0;
          for (const provider of next.providers ?? []) {
            for (const m of provider.models ?? []) {
              const k = keyOf(provider.id, m.model);
              if (unrestricted || modelAllowed.has(k) || providerAllowed.has(provider.id)) set.add(k);
            }
          }
          setSelection(set);
          setDefaultEffort(next.config.defaultReasoningEffort ?? '');
          setPort(String(next.config.port ?? 8394));
          setGroupPrefix(next.config.groupPrefix ?? 'dsh');
          setApiKey(next.config.apiKey ?? '');
        } catch (error) {
          setLoadError(error instanceof Error ? error.message : String(error));
        }
      }, []);

      useEffect(() => { void load(); }, [load]);

      // summary 视图只给出当前模型数量，供插件列表里一行展示。
      if (view === 'summary') {
        if (loadError) return h('span', { style: S.muted }, '配置读取失败');
        if (state === null) return h('span', { style: S.muted }, '加载中…');
        return h('span', { style: S.muted },
          `暴露 ${state.exposedCount} / ${state.totalCount} 个模型`);
      }

      const toggle = (k) => {
        setSelection((prev) => {
          const next = new Set(prev);
          if (next.has(k)) next.delete(k); else next.add(k);
          return next;
        });
      };

      const toggleProvider = (providerId, models, on) => {
        setSelection((prev) => {
          const next = new Set(prev);
          for (const m of models) {
            const k = keyOf(providerId, m.model);
            if (on) next.add(k); else next.delete(k);
          }
          return next;
        });
      };

      /**
       * 把勾选集合折算成配置：
       *   · 某个 provider 的模型被全选 → 记入 allowProviders，不逐个列 allowModels；
       *   · 只选了一部分 → 该 provider 的每个模型都写进 allowModels。
       * 这样全选时配置短、且新模型自动加入；部分选时才是精确白名单。
       */
      const serialize = () => {
        const providers = state?.providers ?? [];
        const allowProviders = [];
        const allowModels = [];
        for (const provider of providers) {
          const models = provider.models ?? [];
          if (models.length === 0) continue;
          const picked = models.filter((m) => selection.has(keyOf(provider.id, m.model)));
          if (picked.length === 0) continue;
          if (picked.length === models.length) {
            allowProviders.push(provider.id);
          } else {
            for (const m of picked) allowModels.push(keyOf(provider.id, m.model));
          }
        }
        return { allowProviders, allowModels };
      };

      const dirty = useMemo(() => {
        if (state === null) return false;
        const { allowProviders, allowModels } = serialize();
        const cur = state.config;
        const same = (a, b) => a.length === b.length && [...a].sort().join() === [...b].sort().join();
        return !same(allowProviders, cur.allowProviders ?? [])
          || !same(allowModels, cur.allowModels ?? [])
          || defaultEffort !== (cur.defaultReasoningEffort ?? '')
          || port !== String(cur.port ?? '')
          || groupPrefix !== (cur.groupPrefix ?? '')
          || apiKey !== (cur.apiKey ?? '');
      }, [state, selection, defaultEffort, port, groupPrefix, apiKey]);

      const save = async () => {
        setBusy(true);
        setFeedback(null);
        try {
          const { allowProviders, allowModels } = serialize();
          const portNum = Number(port);
          if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
            throw new Error('端口必须是 1-65535 之间的整数');
          }
          const payload = {
            allowProviders,
            allowModels,
            defaultReasoningEffort: defaultEffort,
            port: portNum,
            groupPrefix,
            apiKey,
          };
          const result = await postConfig(payload);
          setFeedback({ kind: 'ok', text: `已保存：${(result.saved ?? []).join('、')}。插件正在重启以加载新配置。` });
          // 配置变更会触发插件重启，稍后重读一次状态。
          setTimeout(() => { void load(); }, 1500);
        } catch (error) {
          setFeedback({ kind: 'err', text: error instanceof Error ? error.message : String(error) });
        } finally {
          setBusy(false);
        }
      };

      if (loadError) {
        return h('div', { style: S.wrap },
          h(Message, { kind: 'err' }, loadError),
          h('button', { style: S.btn, onClick: () => { void load(); } }, '重试'),
        );
      }
      if (state === null) {
        return h('div', { style: S.wrap }, h('span', { style: S.muted }, '加载配置…'));
      }

      return h('div', { style: S.wrap },
        h('div', { style: S.header },
          h('p', { style: S.title }, '本地 OpenAI 兼容网关'),
          h('span', { style: S.tag }, `暴露 ${state.exposedCount} / ${state.totalCount}`),
        ),
        h('p', { style: S.hint },
          'Codex、cc-switch 等客户端通过 http://127.0.0.1:' + (port || String(state.config.port)) + '/v1 调用，模型就是下面勾选的这些。'),

        h(ModelPicker, { state, selection, toggle, toggleProvider }),

        h('div', { style: S.section },
          h('p', { style: S.sectionTitle }, '思考强度'),
          h(Field, {
            label: '客户端没传 reasoning_effort 时',
            hint: state.config.reasoningEffortExclude?.length
              ? `排除名单：${state.config.reasoningEffortExclude.join('、')}`
              : '所有模型都适用。各模型能到的最高档不同，由它自己声明的档位表决定。',
          },
            h('select', {
              style: S.select,
              value: defaultEffort,
              onChange: (e) => setDefaultEffort(e.target.value),
            },
              h('option', { value: '' }, '交给上游自己的默认'),
              h('option', { value: 'highest' }, '用该模型能到的最高档'),
            ),
          ),
        ),

        h('div', { style: S.section },
          h('p', { style: S.sectionTitle }, '服务'),
          h('div', { style: S.row },
            h(Field, { label: '端口', hint: '改端口需同步改客户端配置。' },
              h('input', {
                style: { ...S.input, width: 110 }, value: port,
                inputMode: 'numeric',
                onChange: (e) => setPort(e.target.value.trim()),
              }),
            ),
            h(Field, { label: '模型 id 前缀', hint: '最终形如 dsh/workbuddy/xxx。' },
              h('input', {
                style: { ...S.input, width: 110 }, value: groupPrefix,
                onChange: (e) => setGroupPrefix(e.target.value.trim()),
              }),
            ),
          ),
          h('p', { style: S.hint },
            '客户端调用的地址是 http://127.0.0.1:' + (port || '8394') + '/v1'),
        ),

        h('div', { style: S.section },
          h('p', { style: S.sectionTitle }, '访问口令'),
          h(Field, {
            label: 'Bearer 口令',
            hint: apiKey === ''
              ? '留空 = 关闭校验，任何本机进程都能调用。'
              : '客户端调用时需带 Authorization: Bearer <该值>。',
          },
            h('div', { style: S.row },
              h('input', {
                style: { ...S.input, flex: 1, minWidth: 160, fontFamily: 'monospace' },
                type: showKey ? 'text' : 'password',
                value: apiKey,
                spellCheck: false,
                autoComplete: 'off',
                onChange: (e) => setApiKey(e.target.value),
              }),
              h('button', {
                style: S.btn,
                type: 'button',
                onClick: () => setShowKey((v) => !v),
              }, showKey ? '隐藏' : '显示'),
              h('button', {
                style: S.btn,
                type: 'button',
                onClick: () => {
                  // 生成随机口令：取 24 字节的十六进制，避开需要转义的字符。
                  const bytes = new Uint8Array(24);
                  (globalThis.crypto ?? window.crypto).getRandomValues(bytes);
                  const next = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
                  setApiKey(next);
                  setShowKey(true);
                },
              }, '生成随机值'),
            ),
          ),
          apiKey !== '' && showKey
            ? h('p', { style: S.hint },
                '改口令后，所有调用方（cc-switch、定时任务脚本等）都要同步更新，否则会返回 401。')
            : null,
        ),

        h(Message, { kind: feedback?.kind }, feedback?.text),

        h('div', { style: S.bar },
          h('button', {
            style: { ...S.btnPrimary, ...(busy || !dirty ? S.btnDisabled : {}) },
            disabled: busy || !dirty,
            onClick: () => { void save(); },
          }, busy ? '保存中…' : dirty ? '保存并重启插件' : '没有改动'),
          h('button', {
            style: { ...S.btn, ...(busy ? S.btnDisabled : {}) },
            disabled: busy,
            onClick: () => { void load(); },
          }, '重新读取'),
          dirty ? h('span', { style: S.muted }, '有未保存的改动') : null,
        ),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-model-bridge',
          order: 10,
        }, ConfigPanel));
      },
    };
  },
});
