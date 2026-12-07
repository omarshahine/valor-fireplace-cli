export enum FlameHeight {
    Step0 = '3830',
    Step1 = '3842',
    Step2 = '3937',
    Step3 = '4132',
    Step4 = '4145',
    Step5 = '4239',
    Step6 = '4335',
    Step7 = '4430',
    Step8 = '4443',
    Step9 = '4537',
    Step10 = '4633',
    Step11 = '4646',
    StepUndefined = 'undefined',
  }

export class FlameHeightUtils {
  private static readonly steps: FlameHeight[] = Object.values(FlameHeight).filter(
    (height) => height !== FlameHeight.StepUndefined,
  );

  public static ofPercentage(value: number): FlameHeight {
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new RangeError("Flame percentage must be between 0 and 1");
    }
    return this.steps[Math.ceil(value * (this.steps.length - 1))];
  }

  public static toPercentage(height: FlameHeight): number {
    const index = this.steps.indexOf(height);
    if (index < 0) throw new RangeError("Invalid flame height");
    return index / (this.steps.length - 1);
  }
}
