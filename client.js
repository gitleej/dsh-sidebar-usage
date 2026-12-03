/**
 * Browser half of the sidebar usage plugin: a compact balance / today-usage card
 * in the sidebar foot, above Settings. Data comes from the Host half's exact
 * `/api/sidebar-usage/state` route; nothing here touches account credentials.
 *
 * @module @local/dsh-sidebar-usage/client
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-sidebar-usage',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Locale namespace owned by this plugin. */
    const NS = 'sidebarUsage'
    /** Poll interval; the Host caches balance reads separately. */
    const REFRESH_MS = 20000
    /** Relative route: resolves under the page origin (Web) and the app scheme (Desktop). */
    const STATE_PATH = 'api/sidebar-usage/state'
    /** Owner-only route that validates and stores a pasted Platform session token. */
    const TOKEN_PATH = 'api/sidebar-usage/token'

    /**
     * Release version of this browser build, published in the boot payload; the
     * Platform client headers of the wallet read need it.
     * @returns {string} release label, empty when the payload omits it.
     */
    function clientVersion() {
      const release = window.__DSH_BOOT__ && window.__DSH_BOOT__.release
      return release && typeof release.version === 'string' ? release.version : ''
    }

    const zh = {
      title: '余额与用量',
      balance: '余额',
      bonus: '赠送',
      today: '今日',
      tokens: 'tokens',
      cost: '估算消费',
      input: '未缓存输入',
      cacheRead: '缓存命中',
      cacheWrite: '缓存写入',
      output: '输出',
      total: '合计',
      detail: '明细',
      collapse: '收起明细',
      refresh: '刷新',
      updated: '更新于',
      estimate: '按官方定价估算',
      peak: '高峰',
      offPeak: '闲时',
      est: '估',
      retry: '点击重试',
      officialNote: '官方用量与消费',
      utcDay: '月度接口 · UTC 日',
      localEarly: '本地补 00:00–{boundary}',
      localDayNote: '本地统计（平台日自 {boundary} 起算）',
      officialUnavailable: '官方接口不可用',
      useToken: '填入平台 token',
      tokenPlaceholder: '粘贴平台 userToken',
      save: '保存',
      cancel: '取消',
      saving: '校验中…',
      saved: '已保存',
      signedOut: '未登录',
      failed: '读取失败',
      unavailable: '不可用',
      loading: '加载中',
      noData: '暂无数据',
      tooltipHint: '点击查看今日用量明细',
      railHint: '今日用量',
    }

    const en = {
      title: 'Balance and usage',
      balance: 'Balance',
      bonus: 'Bonus',
      today: 'Today',
      tokens: 'tokens',
      cost: 'Est. spend',
      input: 'Uncached input',
      cacheRead: 'Cache hit',
      cacheWrite: 'Cache write',
      output: 'Output',
      total: 'Total',
      detail: 'Details',
      collapse: 'Hide details',
      refresh: 'Refresh',
      updated: 'Updated',
      estimate: 'Estimated from official pricing',
      peak: 'peak',
      offPeak: 'off-peak',
      est: 'est.',
      retry: 'click to retry',
      officialNote: 'Official usage and spend',
      utcDay: 'monthly endpoint · UTC days',
      localEarly: 'local {boundary} pre-boundary slice',
      localDayNote: 'local only (Platform day starts {boundary})',
      officialUnavailable: 'Official endpoint unavailable',
      useToken: 'Use a Platform token',
      tokenPlaceholder: 'Paste the Platform userToken',
      save: 'Save',
      cancel: 'Cancel',
      saving: 'Checking…',
      saved: 'Saved',
      signedOut: 'Signed out',
      failed: 'Read failed',
      unavailable: 'Unavailable',
      loading: 'Loading',
      noData: 'No data',
      tooltipHint: 'Open today\'s usage details',
      railHint: 'Today usage',
    }

    const dictionaries = { zh, en }

    const CSS = `
.dsh-su-slot { display: flex; flex-direction: column; width: 100%; min-width: 0; padding: 0 var(--dsh-sidebar-inline-padding, 8px) 6px; box-sizing: border-box; }
.dsh-su-card { display: flex; flex-direction: column; gap: 3px; width: 100%; min-width: 0; margin: 0; padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l2, rgba(120, 120, 130, 0.18)); border-radius: 10px; background: var(--dsw-alias-card-fill, rgba(120, 120, 130, 0.06)); font: inherit; color: inherit; text-align: start; cursor: pointer; box-sizing: border-box; }
.dsh-su-card:hover { background: var(--dsw-alias-card-fill-hover, rgba(120, 120, 130, 0.1)); }
.dsh-su-card:focus-visible { outline: 2px solid var(--dsw-alias-border-selected, #4d6bfe); outline-offset: 1px; }.dsh-su-row { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; font-size: 12px; line-height: 16px; min-width: 0; }
.dsh-su-label { flex: none; color: var(--dsw-alias-label-tertiary, #8a8a94); }
.dsh-su-value { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--dsw-alias-label-primary, #1f1f24); font-weight: 500; font-variant-numeric: tabular-nums; }
.dsh-su-sub { color: var(--dsw-alias-label-caption, #9a9aa4); font-size: 11px; line-height: 15px; }
.dsh-su-detail { display: grid; grid-template-columns: 1fr auto; gap: 2px 8px; margin: 4px 0 0; padding: 6px 10px 0; border-top: 1px solid var(--dsw-alias-border-l1, rgba(120, 120, 130, 0.14)); font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-tertiary, #8a8a94); }
.dsh-su-detail > span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-su-detail > span:nth-child(even) { color: var(--dsw-alias-label-secondary, #5a5a63); font-variant-numeric: tabular-nums; text-align: end; }
.dsh-su-note { grid-column: 1 / -1; white-space: normal; overflow: visible; text-overflow: clip; color: var(--dsw-alias-label-caption, #9a9aa4); font-size: 10px; line-height: 14px; text-align: start; }
.dsh-su-token { grid-column: 1 / -1; display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-top: 4px; }
.dsh-su-token input { flex: 1 1 90px; min-width: 0; padding: 3px 6px; border: 1px solid var(--dsw-alias-border-l2, rgba(120, 120, 130, 0.24)); border-radius: 6px; background: transparent; color: inherit; font: inherit; font-size: 11px; }
.dsh-su-btn { padding: 3px 8px; border: 1px solid var(--dsw-alias-border-l2, rgba(120, 120, 130, 0.24)); border-radius: 6px; background: transparent; color: var(--dsw-alias-label-secondary, #5a5a63); font: inherit; font-size: 11px; cursor: pointer; }
.dsh-su-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(120, 120, 130, 0.08)); }
.dsh-su-btn:disabled { opacity: 0.6; cursor: default; }
.dsh-su-token-msg { flex-basis: 100%; font-size: 10px; line-height: 14px; color: var(--dsw-alias-label-caption, #9a9aa4); white-space: normal; }
.dsh-su-token-msg.dsh-su-error { color: var(--dsw-alias-state-error-primary, #d93f3f); }
.dsh-su-rail { display: flex; align-items: center; justify-content: center; width: 36px; height: 36px; margin: 0 auto; border-radius: 10px; color: var(--dsw-alias-label-secondary, #5a5a63); }
.dsh-su-rail:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(120, 120, 130, 0.08)); }
.dsh-su-error { color: var(--dsw-alias-state-error-primary, #d93f3f); }
`

    /**
     * Translate one key for the active locale.
     * @param {string} locale - active locale id.
     * @param {string} key - dictionary key.
     * @returns {string} localized copy, falling back to English and the key.
     */
    function translate(locale, key) {
      const primary = String(locale || '').split('-')[0]
      const table = dictionaries[locale] ?? dictionaries[primary] ?? dictionaries.en
      return table[key] ?? dictionaries.en[key] ?? key
    }

    /**
     * Compact token counts: 12.4K, 1.28M, 3.05G.
     * @param {number} value - token count.
     * @returns {string} display text.
     */
    function formatTokens(value) {
      const n = Number(value) || 0
      if (n >= 1e9) return `${(n / 1e9).toFixed(2)}G`
      if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`
      if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`
      return String(Math.round(n))
    }

    /**
     * Currency text: cents for ordinary amounts, four decimals below one cent.
     * @param {number|string} value - amount.
     * @param {string} symbol - currency symbol.
     * @returns {string} display text.
     */
    function formatMoney(value, symbol) {
      const n = Number(value)
      if (!Number.isFinite(n)) return '—'
      if (n === 0) return `${symbol}0.00`
      if (n < 0) return `-${symbol}${(-n).toFixed(2)}`
      if (n < 0.01) return `${symbol}${n.toFixed(4)}`
      // Platform truncates positive amounts to cents instead of rounding them.
      return `${symbol}${(Math.floor(n * 100) / 100).toFixed(2)}`
    }

    /**
     * Currency symbol for one wallet currency.
     * @param {string} currency - ISO code reported by Platform.
     * @returns {string} symbol.
     */
    function currencySymbol(currency) {
      return currency === 'USD' ? '$' : '¥'
    }

    /**
     * Total of one wallet list.
     * @param {Array<{balance: string}>} wallets - wallets of one currency.
     * @returns {number} summed amount.
     */
    function walletTotal(wallets) {
      if (!Array.isArray(wallets)) return 0
      return wallets.reduce((sum, wallet) => sum + (Number(wallet?.balance) || 0), 0)
    }

    /**
     * Accept the bare token, the quoted string, or the whole localStorage JSON
     * envelope a user copies out of the Platform console.
     * @param {string} raw - text from the input.
     * @returns {string} bare token.
     */
    function normalizeToken(raw) {
      let text = String(raw ?? '').trim()
      if (text.length >= 2) {
        const first = text[0]
        const last = text[text.length - 1]
        if ((first === '"' && last === '"') || (first === '\'' && last === '\'')) text = text.slice(1, -1).trim()
      }
      if (text.startsWith('{')) {
        try {
          const parsed = JSON.parse(text)
          if (typeof parsed?.value === 'string') text = parsed.value.trim()
          else if (typeof parsed?.userToken === 'string') text = parsed.userToken.trim()
          else if (typeof parsed?.token === 'string') text = parsed.token.trim()
        } catch {
          // Not JSON; keep the pasted text.
        }
      }
      return text
    }

    /**
     * Poll the Host snapshot while the card is mounted.
     * @param {string} locale - active locale id passed to the Host.
     * @returns {{value: object|null, failed: boolean, reload: () => void}} polled state.
     */
    function useSnapshot(locale) {
      const [value, setValue] = React.useState(null)
      const [failed, setFailed] = React.useState(false)
      const [tick, setTick] = React.useState(0)
      const localeRef = React.useRef(locale)
      localeRef.current = locale
      React.useEffect(() => {
        let alive = true
        let controller = null
        const load = async () => {
          controller?.abort()
          const current = new AbortController()
          controller = current
          try {
            const response = await fetch(`${STATE_PATH}?locale=${encodeURIComponent(localeRef.current)}&version=${encodeURIComponent(clientVersion())}`, {
              signal: current.signal,
              credentials: 'same-origin',
              cache: 'no-store',
              headers: { accept: 'application/json' },
            })
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            const next = await response.json()
            if (!alive) return
            setValue(next && next.ok !== false ? next : null)
            setFailed(!next || next.ok === false)
          } catch (error) {
            if (!alive || current.signal.aborted) return
            setFailed(true)
          }
        }
        void load()
        const timer = window.setInterval(load, REFRESH_MS)
        const onVisible = () => {
          if (document.visibilityState === 'visible') void load()
        }
        document.addEventListener('visibilitychange', onVisible)
        return () => {
          alive = false
          window.clearInterval(timer)
          document.removeEventListener('visibilitychange', onVisible)
          controller?.abort()
        }
      }, [tick])
      return { value, failed, reload: () => setTick(current => current + 1) }
    }

    /**
     * One label/value row.
     * @param {{label: string, value: string, tone?: string}} props - row content.
     * @returns {object} React element.
     */
    function Row(props) {
      return h('div', { className: 'dsh-su-row' },
        h('span', { className: 'dsh-su-label' }, props.label),
        h('span', { className: `dsh-su-value${props.tone === 'error' ? ' dsh-su-error' : ''}` }, props.value))
    }

    /**
     * Balance line text from the Host wallet snapshot.
     * @param {object|null} balance - wallet snapshot.
     * @param {Function} t - translate function.
     * @returns {{primary: string, bonus: string|null}} display text.
     */
    function balanceText(balance, t, failed) {
      if (failed && !balance) return { primary: t('failed'), bonus: null }
      if (!balance) return { primary: t('loading'), bonus: null }
      if (balance.status === 'signed-out') return { primary: t('signedOut'), bonus: null }
      if (balance.status === 'failed') return { primary: t('failed'), bonus: null }
      if (balance.status !== 'ready') return { primary: '—', bonus: null }
      const wallets = balance.wallets ?? []
      const primary = wallets.length > 0 ? wallets[0] : null
      const symbol = currencySymbol(primary?.currency)
      const total = walletTotal(wallets)
      const bonusTotal = walletTotal(balance.bonusWallets)
      return {
        primary: formatMoney(total, symbol),
        bonus: bonusTotal > 0 ? formatMoney(bonusTotal, symbol) : null,
      }
    }

    /**
     * Build the card component bound to one client context.
     * @param {object} ctx - client plugin context.
     * @returns {Function} card component.
     */
    function createCard(ctx) {
      /**
       * The sidebar-foot card: a two-line summary that expands into today's detail.
       * @param {{wide?: boolean, t?: Function}} props - slot owner share.
       * @returns {object} React element.
       */
      function UsageCard(props) {
        const wide = props.wide !== false
        const [open, setOpen] = React.useState(false)
        const subscribe = React.useCallback(listener => ctx.locale.subscribe(listener), [])
        const getLocale = React.useCallback(() => ctx.locale.getSnapshot().active, [])
        const locale = React.useSyncExternalStore(subscribe, getLocale, getLocale)
        const t = props.t ?? (key => translate(locale, key))
        const { value, failed, reload } = useSnapshot(locale)
        const [tokenOpen, setTokenOpen] = React.useState(false)
        const [tokenDraft, setTokenDraft] = React.useState('')
        const [tokenStatus, setTokenStatus] = React.useState(null)

        /**
         * Validate and store the pasted Platform token, then refresh the card.
         * @returns {Promise<void>} resolution after the attempt settles.
         */
        const saveToken = async () => {
          const token = normalizeToken(tokenDraft)
          if (token === '') return
          setTokenStatus({ state: 'saving' })
          try {
            const response = await fetch(TOKEN_PATH, {
              method: 'POST',
              credentials: 'same-origin',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ token, locale }),
            })
            const body = await response.json().catch(() => null)
            if (!response.ok || body === null || body.ok !== true) {
              setTokenStatus({
                state: 'error',
                message: String(body?.detail ?? body?.error ?? `HTTP ${response.status}`),
              })
              return
            }
            setTokenStatus({ state: 'saved' })
            setTokenOpen(false)
            setTokenDraft('')
            reload()
          } catch (error) {
            setTokenStatus({ state: 'error', message: String(error?.message ?? error) })
          }
        }

        const totals = (value && value.totals) || { tokens: 0, cost: 0 }
        const symbol = value && value.currency === 'USD' ? '$' : '¥'
        const balance = balanceText(value && value.balance, t, failed)
        const official = value && value.source === 'official'
        const officialDetail = value && value.official && value.official.detail
          ? String(value.official.detail).slice(0, 48)
          : ''
        const officialFailed = value !== null && !official && value.official
          && value.official.status !== 'off'
          && value.official.status !== 'signed-out'
          && value.official.status !== 'before-boundary'
        const tokensText = value === null ? null : formatTokens(totals.tokens)
        const costText = value === null ? '—' : formatMoney(totals.cost, symbol)
        const summary = value === null
          ? `${t('balance')} ${balance.primary} · ${t('today')} ${failed ? t('failed') : t('loading')}`
          : `${t('balance')} ${balance.primary} · ${t('today')} ${tokensText} tokens / ${official ? '' : `${t('est')} `}${costText}`
        const todayValue = value === null
          ? (failed ? `${t('failed')} · ${t('retry')}` : t('loading'))
          : `${tokensText} tokens · ${official ? '' : `${t('est')} `}${costText} ${open ? '▴' : '▾'}`

        if (!wide) {
          return h('div', { className: 'dsh-su-rail', title: summary, role: 'img', 'aria-label': summary },
            h('style', null, CSS),
            h('svg', { width: 18, height: 18, viewBox: '0 0 36 36', fill: 'none', 'aria-hidden': true },
              h('path', {
                d: 'M18 7A11 11 0 1 1 7.5 20.4',
                stroke: 'currentColor',
                strokeWidth: 3.2,
                strokeLinecap: 'round',
              }),
              h('circle', { cx: 7.5, cy: 20.4, r: 2.7, fill: 'currentColor' })))
        }

        const models = (value && value.models) || []
        const meta = (value && value.official) || {}
        const boundary = Number.isFinite(meta.boundaryHour) && meta.boundaryHour > 0
          ? `${String(meta.boundaryHour).padStart(2, '0')}:00`
          : ''
        let noteParts
        if (official && meta.composition === 'official+local-early') {
          noteParts = [`${t('officialNote')} + ${t('localEarly').replace('{boundary}', boundary)}`]
        } else if (official) {
          noteParts = [meta.approximate ? `${t('officialNote')}（${t('utcDay')}）` : t('officialNote')]
        } else if (meta.composition === 'local-day') {
          noteParts = [t('localDayNote').replace('{boundary}', boundary), t('estimate'), value && value.peak ? t('peak') : t('offPeak')]
        } else {
          noteParts = [t('estimate'), value && value.peak ? t('peak') : t('offPeak')]
        }
        if (officialFailed) noteParts.push(`${t('officialUnavailable')}${officialDetail ? `（${officialDetail}）` : ''}`)
        const tokenControls = officialFailed
          ? h('div', { className: 'dsh-su-token' },
            tokenOpen
              ? [
                h('input', {
                  key: 'token',
                  type: 'password',
                  value: tokenDraft,
                  placeholder: t('tokenPlaceholder'),
                  autoComplete: 'off',
                  spellCheck: false,
                  onChange: event => setTokenDraft(event.target.value),
                  onKeyDown: event => {
                    if (event.key === 'Enter') void saveToken()
                  },
                }),
                h('button', {
                  key: 'save',
                  type: 'button',
                  className: 'dsh-su-btn',
                  disabled: tokenStatus?.state === 'saving',
                  onClick: () => { void saveToken() },
                }, t('save')),
                h('button', {
                  key: 'cancel',
                  type: 'button',
                  className: 'dsh-su-btn',
                  onClick: () => {
                    setTokenOpen(false)
                    setTokenStatus(null)
                  },
                }, t('cancel')),
              ]
              : h('button', {
                type: 'button',
                className: 'dsh-su-btn',
                onClick: () => {
                  setTokenOpen(true)
                  setTokenStatus(null)
                },
              }, t('useToken')),
            tokenStatus?.state === 'saving' ? h('span', { className: 'dsh-su-token-msg' }, t('saving')) : null,
            tokenStatus?.state === 'error' ? h('span', { className: 'dsh-su-token-msg dsh-su-error' }, tokenStatus.message) : null,
            tokenStatus?.state === 'saved' ? h('span', { className: 'dsh-su-token-msg' }, t('saved')) : null)
          : null
        const detail = open && value !== null
          ? h('div', { className: 'dsh-su-detail', id: 'dsh-su-detail' },
            h('span', null, t('input')), h('span', null, formatTokens(totals.input)),
            h('span', null, t('cacheRead')), h('span', null, formatTokens(totals.cacheRead)),
            ...(totals.cacheWrite > 0 ? [h('span', null, t('cacheWrite')), h('span', null, formatTokens(totals.cacheWrite))] : []),
            h('span', null, t('output')), h('span', null, formatTokens(totals.output)),
            h('span', null, t('total')), h('span', null, formatTokens(totals.tokens)),
            ...models.slice(0, 3).flatMap(model => [
              h('span', { key: `${model.model}-name` }, model.model),
              h('span', { key: `${model.model}-value` }, `${formatTokens((model.input || 0) + (model.cacheRead || 0) + (model.cacheWrite || 0) + (model.output || 0))} / ${formatMoney(model.cost, symbol)}`),
            ]),
            h('span', null, t('cost')), h('span', null, formatMoney(totals.cost, symbol)),
            h('span', null, t('updated')),
            h('span', null, Number.isFinite(value.generatedAt)
              ? new Date(value.generatedAt).toLocaleTimeString(locale === 'zh' ? 'zh-CN' : undefined, { hour12: false })
              : '—'),
            h('span', { className: 'dsh-su-note' }, noteParts.join(' · ')),
            tokenControls)
          : null

        return h('div', { className: 'dsh-su-slot' },
          h('style', null, CSS),
          h('div', {
            className: 'dsh-su-card',
            role: 'button',
            tabIndex: 0,
            'aria-expanded': open,
            'aria-controls': open ? 'dsh-su-detail' : undefined,
            title: open ? t('collapse') : t('tooltipHint'),
            onClick: () => {
              setOpen(current => !current)
              reload()
            },
            onKeyDown: event => {
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              setOpen(current => !current)
              reload()
            },
          },
          h(Row, { label: t('balance'), value: balance.primary }),
          balance.bonus !== null ? h('div', { className: 'dsh-su-sub' }, `${t('bonus')} ${balance.bonus}`) : null,
          h(Row, {
            label: t('today'),
            value: todayValue,
            tone: failed ? 'error' : undefined,
          })),
          detail)
      }
      return UsageCard
    }

    return {
      inject: ['slots', 'locale'],
      /**
       * Register the dictionaries and the sidebar-foot occupant.
       * @param {object} ctx - client plugin context.
       * @returns {void}
       */
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'sidebar-usage: dictionaries')
        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action',
          id: 'sidebar-usage',
          order: 10,
          locale: NS,
        }, createCard(ctx)))
      },
    }
  },
})
