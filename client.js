/**
 * dsh-window-pin — client half.
 *
 * One button in the session header's right-hand utilities. It reads the real
 * window state from the Host half and asks it to pin or release the window, so
 * the toggle is one operation shared with the `window_pin` agent tool.
 */
window.__ModuleLoader__.load({
  id: 'dsh-window-pin',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const API = '/api/window-pin'
    const NAMESPACE = 'plugin.window-pin'
    const STYLE_ID = 'dsh-window-pin-style'
    const SLOT = 'conversation.session.header.utilities'

    const messages = {
      zh: {
        label: '窗口置顶',
        pin: '置顶窗口（始终显示在最前）',
        unpin: '取消置顶',
        failed: '切换失败，请再点一次',
      },
      en: {
        label: 'Keep on top',
        pin: 'Keep this window above other windows',
        unpin: 'Stop keeping this window on top',
        failed: 'Could not change the pin state; try again',
      },
    }

    const CSS = [
      '.dsh-window-pin-button{',
      'display:inline-flex;align-items:center;justify-content:center;',
      'width:28px;height:28px;padding:0;margin:0;',
      'border:0;border-radius:8px;background:transparent;',
      'color:var(--dsw-alias-label-secondary,inherit);cursor:pointer;',
      '-webkit-app-region:no-drag;',
      'transition:background .12s ease,color .12s ease,opacity .12s ease;',
      '}',
      '.dsh-window-pin-button:hover{',
      'background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14));',
      'color:var(--dsw-alias-label-primary,inherit);',
      '}',
      '.dsh-window-pin-button:active{background:var(--dsw-alias-interactive-bg-active,rgba(127,127,127,.22))}',
      '.dsh-window-pin-button.is-pinned{',
      'color:var(--dsw-alias-brand-primary,#4d6bfe);',
      'background:var(--dsw-alias-interactive-bg-hover-accent,rgba(77,107,254,.12));',
      '}',
      '.dsh-window-pin-button.is-pending{opacity:.6;cursor:default}',
      '.dsh-window-pin-button:focus-visible{',
      'outline:2px solid var(--dsw-alias-border-selected,currentColor);outline-offset:1px;',
      '}',
    ].join('')

    /** A pushpin: solid when the window is pinned, outlined when it is free. */
    function PinGlyph({ active }) {
      return h(
        'svg',
        {
          width: 16,
          height: 16,
          viewBox: '0 0 16 16',
          'aria-hidden': true,
          focusable: 'false',
        },
        h('path', {
          d: 'M6.15 1.9h3.7v1.4l-.95 1.05v4.05h2.3v1.5H4.8v-1.5h2.3V4.35L6.15 3.3V1.9Z',
          fill: active ? 'currentColor' : 'none',
          stroke: 'currentColor',
          strokeWidth: active ? 0.6 : 1.25,
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M8 9.9v4.2',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
        }),
      )
    }

    function PinButton(props) {
      const t = props.t
      const [pinned, setPinned] = React.useState(false)
      const [supported, setSupported] = React.useState(true)
      const [pending, setPending] = React.useState(false)
      const [failed, setFailed] = React.useState(false)

      React.useEffect(() => {
        let alive = true
        fetch(`${API}/state`, { headers: { accept: 'application/json' } })
          .then((response) => response.json())
          .then((data) => {
            if (!alive || !data) return
            if (data.supported === false) setSupported(false)
            if (typeof data.topmost === 'boolean') setPinned(data.topmost)
          })
          .catch(() => {
            /* the host half may be restarting; the button just keeps its last state */
          })
        return () => {
          alive = false
        }
      }, [])

      const toggle = React.useCallback(() => {
        if (pending) return
        const next = !pinned
        const previous = pinned
        setPending(true)
        setFailed(false)
        setPinned(next)
        fetch(`${API}/set`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ on: next }),
        })
          .then((response) => response.json())
          .then((data) => {
            if (!data || data.ok !== true) {
              setPinned(previous)
              setFailed(true)
              return
            }
            if (typeof data.topmost === 'boolean') setPinned(data.topmost)
          })
          .catch(() => {
            setPinned(previous)
            setFailed(true)
          })
          .finally(() => setPending(false))
      }, [pending, pinned])

      if (!supported) return null

      const tip = failed ? t('failed') : pinned ? t('unpin') : t('pin')
      return h(
        'button',
        {
          type: 'button',
          className:
            'dsh-window-pin-button' + (pinned ? ' is-pinned' : '') + (pending ? ' is-pending' : ''),
          onClick: toggle,
          title: tip,
          'aria-label': tip,
          'aria-pressed': pinned,
          'data-dsh-window-pin': pinned ? 'on' : 'off',
        },
        h(PinGlyph, { active: pinned }),
      )
    }

    return {
      name: 'dsh-window-pin-client',
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          const style = document.createElement('style')
          style.id = STYLE_ID
          style.textContent = CSS
          document.head.appendChild(style)
          return () => {
            try {
              style.remove()
            } catch {
              /* already detached */
            }
          }
        }, 'window-pin: styles')

        ctx.effect(() => ctx.locale.register(NAMESPACE, messages), 'window-pin: locale')
        const t = ctx.locale.bind(NAMESPACE)

        // Bind the copy through a closure: the slot entry keeps only the documented
        // register options, and the button still follows locale changes because `t`
        // reads the active locale on every render.
        const PinButtonBound = (props) => h(PinButton, { ...props, t })

        ctx.slots.inject(SLOT, () =>
          ctx.slots.register(
            {
              name: SLOT,
              id: 'window-pin',
              order: 40,
              label: () => t('label'),
            },
            PinButtonBound,
          ),
        )
      },
    }
  },
})
