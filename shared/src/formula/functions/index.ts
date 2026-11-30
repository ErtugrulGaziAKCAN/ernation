// The Formulas 2.0 function library (parity §2.13). `registerFormulaFunctions` fills a registry;
// formula/index.ts fills `defaultRegistry` with it on import, and tests fill their own.
import type { Registry } from '../types';
import { registerDate } from './date';
import { registerList } from './list';
import { registerLogic } from './logic';
import { registerNumber } from './number';
import { registerPeople } from './people';
import { registerRegex } from './regex';
import { registerStyle } from './style';
import { registerText } from './text';

export function registerFormulaFunctions(registry: Registry): void {
  registerLogic(registry);
  registerNumber(registry);
  registerText(registry);
  registerRegex(registry);
  registerStyle(registry);
  registerDate(registry);
  registerList(registry);
  registerPeople(registry);
}
