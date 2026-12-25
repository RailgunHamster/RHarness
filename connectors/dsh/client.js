window.__ModuleLoader__.load({
  id: '@rharness/native-session-bridge',
  factory() {
    return {
      inject: ['uiWorkspace'],
      apply(ctx) {
        ctx.effect(() => {
          const open = () => {
            const match = /^#rh-session=([a-zA-Z0-9_-]{1,128})$/.exec(location.hash)
            if (match) ctx.uiWorkspace.openSession(match[1])
          }
          window.addEventListener('hashchange', open)
          const timer = setTimeout(open, 0)
          return () => { clearTimeout(timer); window.removeEventListener('hashchange', open) }
        })
      },
    }
  },
})
