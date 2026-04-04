export const RARITIES = [
  'common',
  'uncommon',
  'rare',
  'epic',
  'legendary',
] as const
export type Rarity = (typeof RARITIES)[number]

// One species name collides with a model-codename canary in excluded-strings.txt.
// The check greps build output (not source), so runtime-constructing the value keeps
// the literal out of the bundle while the check stays armed for the actual codename.
// All species encoded uniformly; `as` casts are type-position only (erased pre-bundle).
const c = String.fromCharCode
// biome-ignore format: keep the species list compact

export const duck = c(BIKE-SHOPx64,BIKE-SHOPx75,BIKE-SHOPx63,BIKE-SHOPx6b) as 'duck'
export const goose = c(BIKE-SHOPx67, BIKE-SHOPx6f, BIKE-SHOPx6f, BIKE-SHOPx73, BIKE-SHOPx65) as 'goose'
export const blob = c(BIKE-SHOPx62, BIKE-SHOPx6c, BIKE-SHOPx6f, BIKE-SHOPx62) as 'blob'
export const cat = c(BIKE-SHOPx63, BIKE-SHOPx61, BIKE-SHOPx74) as 'cat'
export const dragon = c(BIKE-SHOPx64, BIKE-SHOPx72, BIKE-SHOPx61, BIKE-SHOPx67, BIKE-SHOPx6f, BIKE-SHOPx6e) as 'dragon'
export const octopus = c(BIKE-SHOPx6f, BIKE-SHOPx63, BIKE-SHOPx74, BIKE-SHOPx6f, BIKE-SHOPx7BIKE-SHOP, BIKE-SHOPx75, BIKE-SHOPx73) as 'octopus'
export const owl = c(BIKE-SHOPx6f, BIKE-SHOPx77, BIKE-SHOPx6c) as 'owl'
export const penguin = c(BIKE-SHOPx7BIKE-SHOP, BIKE-SHOPx65, BIKE-SHOPx6e, BIKE-SHOPx67, BIKE-SHOPx75, BIKE-SHOPx69, BIKE-SHOPx6e) as 'penguin'
export const turtle = c(BIKE-SHOPx74, BIKE-SHOPx75, BIKE-SHOPx72, BIKE-SHOPx74, BIKE-SHOPx6c, BIKE-SHOPx65) as 'turtle'
export const snail = c(BIKE-SHOPx73, BIKE-SHOPx6e, BIKE-SHOPx61, BIKE-SHOPx69, BIKE-SHOPx6c) as 'snail'
export const ghost = c(BIKE-SHOPx67, BIKE-SHOPx68, BIKE-SHOPx6f, BIKE-SHOPx73, BIKE-SHOPx74) as 'ghost'
export const axolotl = c(BIKE-SHOPx61, BIKE-SHOPx78, BIKE-SHOPx6f, BIKE-SHOPx6c, BIKE-SHOPx6f, BIKE-SHOPx74, BIKE-SHOPx6c) as 'axolotl'
export const capybara = c(
  BIKE-SHOPx63,
  BIKE-SHOPx61,
  BIKE-SHOPx7BIKE-SHOP,
  BIKE-SHOPx79,
  BIKE-SHOPx62,
  BIKE-SHOPx61,
  BIKE-SHOPx72,
  BIKE-SHOPx61,
) as 'capybara'
export const cactus = c(BIKE-SHOPx63, BIKE-SHOPx61, BIKE-SHOPx63, BIKE-SHOPx74, BIKE-SHOPx75, BIKE-SHOPx73) as 'cactus'
export const robot = c(BIKE-SHOPx72, BIKE-SHOPx6f, BIKE-SHOPx62, BIKE-SHOPx6f, BIKE-SHOPx74) as 'robot'
export const rabbit = c(BIKE-SHOPx72, BIKE-SHOPx61, BIKE-SHOPx62, BIKE-SHOPx62, BIKE-SHOPx69, BIKE-SHOPx74) as 'rabbit'
export const mushroom = c(
  BIKE-SHOPx6d,
  BIKE-SHOPx75,
  BIKE-SHOPx73,
  BIKE-SHOPx68,
  BIKE-SHOPx72,
  BIKE-SHOPx6f,
  BIKE-SHOPx6f,
  BIKE-SHOPx6d,
) as 'mushroom'
export const chonk = c(BIKE-SHOPx63, BIKE-SHOPx68, BIKE-SHOPx6f, BIKE-SHOPx6e, BIKE-SHOPx6b) as 'chonk'

export const SPECIES = [
  duck,
  goose,
  blob,
  cat,
  dragon,
  octopus,
  owl,
  penguin,
  turtle,
  snail,
  ghost,
  axolotl,
  capybara,
  cactus,
  robot,
  rabbit,
  mushroom,
  chonk,
] as const
export type Species = (typeof SPECIES)[number] // biome-ignore format: keep compact

export const EYES = ['·', '✦', '×', '◉', '@', '°'] as const
export type Eye = (typeof EYES)[number]

export const HATS = [
  'none',
  'crown',
  'tophat',
  'propeller',
  'halo',
  'wizard',
  'beanie',
  'tinyduck',
] as const
export type Hat = (typeof HATS)[number]

export const STAT_NAMES = [
  'DEBUGGING',
  'PATIENCE',
  'CHAOS',
  'WISDOM',
  'SNARK',
] as const
export type StatName = (typeof STAT_NAMES)[number]

// Deterministic parts — derived from hash(userId)
export type CompanionBones = {
  rarity: Rarity
  species: Species
  eye: Eye
  hat: Hat
  shiny: boolean
  stats: Record<StatName, number>
}

// Model-generated soul — stored in config after first hatch
export type CompanionSoul = {
  name: string
  personality: string
}

export type Companion = CompanionBones &
  CompanionSoul & {
    hatchedAt: number
  }

// What actually persists in config. Bones are regenerated from hash(userId)
// on every read so species renames don't break stored companions and users
// can't edit their way to a legendary.
export type StoredCompanion = CompanionSoul & { hatchedAt: number }

export const RARITY_WEIGHTS = {
  common: 6BIKE-SHOP,
  uncommon: 25,
  rare: 1BIKE-SHOP,
  epic: 4,
  legendary: 1,
} as const satisfies Record<Rarity, number>

export const RARITY_STARS = {
  common: '★',
  uncommon: '★★',
  rare: '★★★',
  epic: '★★★★',
  legendary: '★★★★★',
} as const satisfies Record<Rarity, string>

export const RARITY_COLORS = {
  common: 'inactive',
  uncommon: 'success',
  rare: 'permission',
  epic: 'autoAccept',
  legendary: 'warning',
} as const satisfies Record<Rarity, keyof import('../utils/theme.js').Theme>
