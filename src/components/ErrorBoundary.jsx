import React from 'react';

export default class ErrorBoundary extends React.Component {
  state = { failed: false, recovering: false, diagnostic: '' };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidUpdate(previousProps) {
    if (this.state.failed && previousProps.resetKey !== this.props.resetKey) {
      this.setState({ failed: false, recovering: false });
    }
  }

  componentDidCatch(error, info) {
    console.error('Unable to render this view:', error, info.componentStack);
    const errorName = String(error?.name || 'Error').slice(0, 80);
    const safeMessage = String(error?.message || 'Unknown render error')
      .split(' ')
      .map(part => part.startsWith('https://') || part.startsWith('http://') ? '[URL]' : part)
      .join(' ')
      .slice(0, 180);
    const diagnostic = errorName + ': ' + safeMessage;
    this.setState({ diagnostic });
    try {
      window.sessionStorage.setItem('reelbox-root-crash-v1', JSON.stringify({
        name: errorName,
        message: safeMessage,
        at: new Date().toISOString(),
        componentStack: String(info?.componentStack || '').slice(0, 1600),
      }));
    } catch { /* Crash diagnostics are optional and stay on this device. */ }
    this.props.onError?.(error, info);

    // Recover a root-level PWA/render crash once. If the same code error returns
    // after a clean shell reload, leave the recovery screen visible instead of looping.
    if (this.props.autoRecover) {
      let attempted = false;
      try {
        attempted = window.sessionStorage.getItem('reelbox-root-recovery-v1') === '1';
        if (!attempted) window.sessionStorage.setItem('reelbox-root-recovery-v1', '1');
      } catch { /* A blocked session store must not stop the fallback UI. */ }
      if (!attempted) {
        Promise.resolve(this.props.onRecover?.())
          .catch(() => {})
          .finally(() => window.location.reload());
      }
    }
  }

  render() {
    if (!this.state.failed) return this.props.children;
    if (this.props.fallback) return this.props.fallback;

    const recover = async () => {
      if (this.state.recovering) return;
      this.setState({ recovering: true });
      try {
        await this.props.onRecover?.();
        window.location.reload();
      } catch {
        window.location.reload();
      }
    };

    return (
      <main role="alert" className="app-crash-screen">
        <div className="app-crash-card">
          <span className="app-crash-mark">R</span>
          <p className="app-crash-eyebrow">REELBOX RECOVERY</p>
          <h1>App ko recover karna hai</h1>
          <p className="app-crash-copy">Temporary app data ya purani installed files ki wajah se startup ruk gaya. Tumhari saved movies ya admin session delete nahi hongi.</p>
          <button type="button" onClick={recover} disabled={this.state.recovering} className="app-crash-primary">
            {this.state.recovering ? 'REPAIRING APP…' : 'REPAIR APP & REOPEN'}
          </button>
          <button type="button" onClick={() => window.location.reload()} className="app-crash-secondary">RETRY WITHOUT REPAIR</button>
          {this.state.diagnostic && <details className="app-crash-diagnostic">
            <summary>Technical error detail</summary>
            <code>{this.state.diagnostic}</code>
          </details>}
          <p className="app-crash-footnote">Repair sirf ReelBox ka temporary catalogue cache aur service-worker shell reset karti hai.</p>
        </div>
      </main>
    );
  }
}
