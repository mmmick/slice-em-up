import { Pane, type FolderApi } from 'tweakpane';
import type { Tuning } from '../sim';

type Range = [min: number, max: number, step?: number];

/** Slider ranges. Anything missing gets an automatic range around its current value. */
const RANGES: Record<string, Range> = {
  'physics.gravity': [-30, 0, 0.01],
  'physics.solverIterations': [1, 32, 1],
  'physics.maxCcdSubsteps': [1, 16, 1],

  'player.moveSpeed': [0, 12],
  'player.turnKeySpeed': [0, 8],
  'player.lookSensitivity': [0.0002, 0.01, 0.0001],

  'aim.sensitivity': [0.0005, 0.02, 0.0001],
  'aim.reachX': [0.1, 1.5],
  'aim.reachY': [0.1, 1.5],
  'aim.reachZ': [0, 1.5],
  'aim.arcDepth': [0, 1],
  'aim.shoulderX': [-0.5, 0.5],
  'aim.shoulderY': [-0.5, 1],
  'aim.bladeUpBias': [-1, 2],
  'aim.bladeForwardBias': [-1, 2],
  'aim.edgeTurnRate': [0, 1],
  'aim.edgeMinSpeed': [0, 5],
  'aim.returnToCenter': [0, 10],

  'sword.bladeLength': [0.3, 1.8],
  'sword.bladeWidth': [0.01, 0.15, 0.001],
  'sword.bladeThickness': [0.004, 0.05, 0.001],
  'sword.gripLength': [0.08, 0.5],
  'sword.bladeMass': [0.1, 5],
  'sword.hiltMass': [0.05, 3],
  'sword.linearDamping': [0, 5],
  'sword.angularDamping': [0, 5],
  'sword.friction': [0, 2],
  'sword.restitution': [0, 1],

  'pd.posFrequency': [0.5, 30],
  'pd.posDampingRatio': [0, 3],
  'pd.maxForce': [10, 3000, 1],
  'pd.rotFrequency': [0.5, 30],
  'pd.rotDampingRatio': [0, 3],
  'pd.maxTorque': [1, 500, 0.5],
  'pd.gravityComp': [0, 1.5],
  'pd.velocityFeedforward': [0, 1.5],
  'pd.armMassComp': [0, 2],

  'body.mass': [20, 150, 1],
  'body.standHeight': [0.5, 1.3],
  'body.hoverFrequency': [0.5, 10],
  'body.hoverDamping': [0, 3],
  'body.moveGain': [0, 40],
  'body.maxMoveForce': [0, 5000, 1],
  'body.uprightFrequency': [0.5, 20],
  'body.uprightDamping': [0, 3],
  'body.maxUprightTorque': [0, 3000, 1],
  'body.limbFrequency': [0.5, 20],
  'body.limbDamping': [0, 3],
  'body.limbMaxTorque': [0, 1000, 1],
  'body.armFrequency': [0.5, 20],
  'body.armMaxTorque': [0, 1000, 1],
  'body.reaction': [0, 1],
  'body.torsoTwist': [0, 1.5],
  'body.gaitFrequency': [0, 20],
  'body.gaitSwing': [0, 1.2],
  'body.kneeBend': [0, 2],
  'body.kneelHeight': [0.2, 1],
  'body.crawlHeight': [0.1, 0.8],
  'body.oneLegSpeed': [0, 1],
  'body.noLegSpeed': [0, 1],
  'body.oneArmForce': [0, 1],
  'body.getUpSeconds': [0, 5],
  'body.getUpBoost': [0, 10],
  'cutting.minLimbFraction': [0.01, 0.45],

  'props.boxSize': [0.1, 2],
  'props.boxMass': [0.5, 100],

  'bamboo.stalksPerGrove': [1, 12, 1],
  'bamboo.segments': [1, 8, 1],
  'bamboo.segmentLength': [0.2, 1.5],
  'bamboo.radius': [0.015, 0.15, 0.001],
  'bamboo.density': [50, 1500, 1],

  'cutting.cutSpeedThreshold': [0, 30],
  'cutting.edgeTolerance': [0, 1],
  'cutting.minPieceVolume': [0.000001, 0.001, 0.000001],
  'cutting.cutDrag': [0, 1],
  'cutting.separation': [0, 5],
  'cutting.maxEntities': [50, 1500, 1],

  'combat.respawnSeconds': [0.5, 10],

  'camera.distance': [0.5, 10],
  'camera.height': [-1, 5],
  'camera.shoulderOffset': [-2, 2],
  'camera.lookHeight': [-1, 3],
  'camera.lookAhead': [0, 10],
  'camera.fov': [30, 110, 1],
  'camera.followSmoothing': [1, 40],
};

function autoRange(v: number): Range {
  if (v === 0) return [-1, 1];
  const a = Math.abs(v);
  return v > 0 ? [0, a * 4] : [-a * 4, a * 4];
}

export interface PanelActions {
  reset: () => void;
  /** any slider moved (debounced by the caller if needed) */
  changed: () => void;
}

export class DebugPanel {
  private readonly pane: Pane;

  constructor(container: HTMLElement, private readonly tuning: Tuning, actions: PanelActions) {
    this.pane = new Pane({ container, title: 'Tuning (Tab)' });
    this.pane.hidden = true;

    const root = this.tuning as unknown as Record<string, Record<string, number>>;
    for (const [section, values] of Object.entries(root)) {
      const folder: FolderApi = this.pane.addFolder({ title: section, expanded: section === 'pd' || section === 'aim' });
      for (const [key, value] of Object.entries(values)) {
        if (typeof value !== 'number') continue;
        const [min, max, step] = RANGES[`${section}.${key}`] ?? autoRange(value);
        folder.addBinding(values, key, { min, max, step: step ?? Math.max(0.001, (max - min) / 1000) });
      }
    }

    const actionsFolder = this.pane.addFolder({ title: 'actions' });
    if (import.meta.env.DEV) {
      actionsFolder.addButton({ title: 'Save → src/tuning.json' }).on('click', () => void this.save());
    }
    actionsFolder.addButton({ title: 'Copy JSON' }).on('click', () => {
      void navigator.clipboard.writeText(JSON.stringify(this.tuning, null, 2));
      this.flash('copied to clipboard');
    });
    actionsFolder.addButton({ title: 'Reset scene (R, solo only)' }).on('click', actions.reset);
    this.pane.on('change', () => actions.changed());
  }

  /** Guests can't change the shared simulation; the host's values are used. */
  setLocked(locked: boolean): void {
    this.pane.disabled = locked;
    this.pane.title = locked ? 'Tuning (host controls the match)' : 'Tuning (Tab)';
  }

  get visible(): boolean {
    return !this.pane.hidden;
  }

  toggle(): void {
    this.pane.hidden = !this.pane.hidden;
  }

  /** Re-read values after an external change (HMR). */
  refresh(): void {
    this.pane.refresh();
  }

  private async save(): Promise<void> {
    try {
      const res = await fetch('/__tuning/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(this.tuning),
      });
      this.flash(res.ok ? 'saved tuning.json' : `save failed: ${await res.text()}`);
    } catch (err) {
      this.flash(`save failed: ${String(err)}`);
    }
  }

  private flash(msg: string): void {
    const old = this.pane.title;
    this.pane.title = msg;
    setTimeout(() => (this.pane.title = old), 1500);
  }
}
