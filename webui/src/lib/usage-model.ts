const SEPARATORS = /[^a-z0-9]/g;

function identity(value: string): string {
  return value.toLowerCase().replace(SEPARATORS, "");
}

export function normalizeUsageModel(provider: string, model: string): string {
  const separator = model.indexOf("/");
  if (separator <= 0) return model;
  const prefix = identity(model.slice(0, separator));
  const owner = identity(provider);
  return prefix && owner.startsWith(prefix) ? model.slice(separator + 1) : model;
}
