import type uPlot from 'uplot'

/**
 * Stands in for uPlot in tests: jsdom has no canvas (or matchMedia, which
 * uPlot reads on import). Records each chart's options and latest data, and
 * can run its draw hooks against a fake canvas context.
 */
export default class FakeUplot {
  static instances: FakeUplot[] = []
  readonly opts: uPlot.Options
  data: uPlot.AlignedData
  destroyed = false

  constructor(opts: uPlot.Options, data: uPlot.AlignedData) {
    this.opts = opts
    this.data = data
    FakeUplot.instances.push(this)
  }

  setData(data: uPlot.AlignedData) {
    this.data = data
  }

  setSize() {}

  destroy() {
    this.destroyed = true
  }
}

beforeEach(() => {
  FakeUplot.instances = []
})
