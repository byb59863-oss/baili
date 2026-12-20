'use strict';
/**
 * P3-分阶段耗时和思考占比面板：记录每个阶段的起止时间、token 消耗，
 * 输出结构化面板数据供前端展示。
 *
 * 纯逻辑模块：不依赖浏览器和模型。
 */

class StageTracker {
  constructor() {
    this.stages = [];
    this._current = null;
    this._startMs = Date.now();
  }

  /** 开始一个新阶段。如果上一个阶段未结束，自动结束它。 */
  begin(name, meta) {
    if (this._current) this.end();
    this._current = {
      name: String(name || 'unknown'),
      meta: meta && typeof meta === 'object' ? meta : {},
      startMs: Date.now(),
      endMs: null,
      tokens: { in: 0, out: 0 },
      thinkingTokens: 0,
    };
  }

  /** 结束当前阶段。 */
  end(tokens, thinkingTokens) {
    if (!this._current) return;
    this._current.endMs = Date.now();
    if (tokens && typeof tokens === 'object') {
      this._current.tokens.in = Math.max(0, tokens.in || 0);
      this._current.tokens.out = Math.max(0, tokens.out || 0);
    }
    if (typeof thinkingTokens === 'number' && isFinite(thinkingTokens)) {
      this._current.thinkingTokens = Math.max(0, thinkingTokens);
    }
    this.stages.push(this._current);
    this._current = null;
  }

  /** 获取面板数据（只读快照）。 */
  snapshot() {
    const stages = this.stages.map((s) => ({
      name: s.name,
      meta: s.meta,
      durationMs: (s.endMs || Date.now()) - s.startMs,
      tokens: { ...s.tokens },
      thinkingTokens: s.thinkingTokens,
    }));
    const totalMs = Date.now() - this._startMs;
    const totalTokens = stages.reduce((acc, s) => acc + s.tokens.in + s.tokens.out, 0);
    const totalThinking = stages.reduce((acc, s) => acc + s.thinkingTokens, 0);
    // 思考 token 已经包含在输出 token 里（服务商的 completion_tokens 就含 reasoning_tokens），占比 = 思考 / 输出
    const totalOut = stages.reduce((acc, s) => acc + s.tokens.out, 0);
    const thinkingRatio = totalOut > 0 ? Math.min(1, totalThinking / totalOut) : 0;
    return {
      totalMs,
      totalTokens,
      totalThinkingTokens: totalThinking,
      thinkingRatio: +thinkingRatio.toFixed(4),
      stageCount: stages.length,
      stages,
    };
  }

  /** 输出给前端的紧凑格式（每阶段一行）。 */
  formatPanel() {
    const snap = this.snapshot();
    const lines = [
      `总耗时 ${(snap.totalMs / 1000).toFixed(1)}s | 总 token ${snap.totalTokens} | 思考占比 ${(snap.thinkingRatio * 100).toFixed(1)}%`,
      '---',
    ];
    for (const s of snap.stages) {
      const sec = (s.durationMs / 1000).toFixed(1);
      const tok = s.tokens.in + s.tokens.out;
      const thinkPct = s.tokens.out > 0 ? Math.min(100, (s.thinkingTokens / s.tokens.out) * 100).toFixed(0) : '0';
      lines.push(`${s.name}: ${sec}s, ${tok} tok, 思考 ${thinkPct}%`);
    }
    return lines.join('\n');
  }

  /** 一行版（给进度提示 / 日志用）：总耗时、思考占比，再列耗时超过 1 秒的阶段。 */
  formatLine() {
    const snap = this.snapshot();
    const bits = snap.stages.filter((s) => s.durationMs >= 1000 || s.tokens.out > 0)
      .map((s) => s.name + ' ' + (s.durationMs / 1000).toFixed(1) + 's' + (s.tokens.out ? '/' + s.tokens.out + 'tok' : ''));
    return '总 ' + (snap.totalMs / 1000).toFixed(1) + 's，思考占输出 ' + (snap.thinkingRatio * 100).toFixed(0) + '%' + (bits.length ? '；' + bits.join('，') : '');
  }
}

module.exports = { StageTracker };
