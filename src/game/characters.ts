// The runners one can pick. No dependencies: the wire format and the Node tests share it.
const LETTERS = ['a', 'b', 'c', 'd', 'e', 'f'] as const;

export const CHARACTERS = (['male', 'female'] as const).flatMap((body) =>
  LETTERS.map((letter) => ({
    id: `${body}-${letter}` as const,
    label: `${body === 'male' ? 'Masculino' : 'Feminino'} ${letter.toUpperCase()}`,
  })),
);

export type CharacterId = (typeof CHARACTERS)[number]['id'];

export interface Appearance {
  character: CharacterId;
}

export const DEFAULT_APPEARANCE: Appearance = { character: 'male-a' };
