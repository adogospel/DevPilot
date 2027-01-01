export function toFahrenheit(celsius) {
  if (!Number.isFinite(celsius)) throw new TypeError('A finite Celsius temperature is required.');
  return celsius * 9 / 5 + 32;
}
