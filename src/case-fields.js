let lastResult;
let lastEnvelope;

export function caseField(result, index) {
  if (!result?.cases) return result;
  if (index >= 0) return result.cases[index];
  if (result === lastResult) return lastEnvelope;
  const stress = new Float64Array(result.cases[0].stress.length);
  const displacementMagnitude = new Float64Array(result.cases[0].displacement.length / 2);
  for (const fields of result.cases) {
    fields.stress.forEach((value, i) => { stress[i] = Math.max(stress[i], value); });
    for (let i = 0; i < displacementMagnitude.length; i++) {
      displacementMagnitude[i] = Math.max(displacementMagnitude[i], Math.hypot(fields.displacement[2 * i],
        fields.displacement[2 * i + 1]));
    }
  }
  lastResult = result;
  lastEnvelope = { stress, displacementMagnitude, maxStress: result.maxStress,
    maxDisplacement: result.maxDisplacement, residual: result.residual };
  return lastEnvelope;
}

export function nodeMagnitude(result, id) {
  return result.displacementMagnitude?.[id] ?? Math.hypot(result.displacement[2 * id], result.displacement[2 * id + 1]);
}
