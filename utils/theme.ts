import chalk, { Chalk } from 'chalk'
import { env } from './env.js'

export type Theme = {
  autoAccept: string
  bashBorder: string
  autarch: string
  autarchShimmer: string // Lighter version of autarch color for shimmer effect
  autarchBlue_FOR_SYSTEM_SPINNER: string
  autarchBlueShimmer_FOR_SYSTEM_SPINNER: string
  permission: string
  permissionShimmer: string // Lighter version of permission color for shimmer effect
  planMode: string
  ide: string
  promptBorder: string
  promptBorderShimmer: string // Lighter version of promptBorder color for shimmer effect
  text: string
  inverseText: string
  inactive: string
  inactiveShimmer: string // Lighter version of inactive color for shimmer effect
  subtle: string
  suggestion: string
  remember: string
  background: string
  // Semantic colors
  success: string
  error: string
  warning: string
  merged: string
  warningShimmer: string // Lighter version of warning color for shimmer effect
  // Diff colors
  diffAdded: string
  diffRemoved: string
  diffAddedDimmed: string
  diffRemovedDimmed: string
  // Word-level diff highlighting
  diffAddedWord: string
  diffRemovedWord: string
  // Agent colors
  red_FOR_SUBAGENTS_ONLY: string
  blue_FOR_SUBAGENTS_ONLY: string
  green_FOR_SUBAGENTS_ONLY: string
  yellow_FOR_SUBAGENTS_ONLY: string
  purple_FOR_SUBAGENTS_ONLY: string
  orange_FOR_SUBAGENTS_ONLY: string
  pink_FOR_SUBAGENTS_ONLY: string
  cyan_FOR_SUBAGENTS_ONLY: string
  // Grove colors
  professionalBlue: string
  // Chrome colors
  chromeYellow: string
  // TUI V2 colors
  clawd_body: string
  clawd_background: string
  userMessageBackground: string
  userMessageBackgroundHover: string
  /** Message-actions selection. Cool shift toward `suggestion` blue; distinct from default AND userMessageBackground. */
  messageActionsBackground: string
  /** Text-selection highlight background (alt-screen mouse selection). Solid
   *  bg that REPLACES the cell's bg while preserving its fg — matches native
   *  terminal selection. Previously SGR-7 inverse (swapped fg/bg per cell),
   *  which fragmented badly over syntax highlighting. */
  selectionBg: string
  bashMessageBackgroundColor: string

  memoryBackgroundColor: string
  rate_limit_fill: string
  rate_limit_empty: string
  fastMode: string
  fastModeShimmer: string
  // Brief/assistant mode label colors
  briefLabelYou: string
  briefLabelAutarch: string
  // Rainbow colors for ultrathink keyword highlighting
  rainbow_red: string
  rainbow_orange: string
  rainbow_yellow: string
  rainbow_green: string
  rainbow_blue: string
  rainbow_indigo: string
  rainbow_violet: string
  rainbow_red_shimmer: string
  rainbow_orange_shimmer: string
  rainbow_yellow_shimmer: string
  rainbow_green_shimmer: string
  rainbow_blue_shimmer: string
  rainbow_indigo_shimmer: string
  rainbow_violet_shimmer: string
}

export const THEME_NAMES = [
  'dark',
  'light',
  'light-daltonized',
  'dark-daltonized',
  'light-ansi',
  'dark-ansi',
] as const

/** A renderable theme. Always resolvable to a concrete color palette. */
export type ThemeName = (typeof THEME_NAMES)[number]

export const THEME_SETTINGS = ['auto', ...THEME_NAMES] as const

/**
 * A theme preference as stored in user config. `'auto'` follows the system
 * dark/light mode and is resolved to a ThemeName at runtime.
 */
export type ThemeSetting = (typeof THEME_SETTINGS)[number]

/**
 * Light theme using explicit RGB values to avoid inconsistencies
 * from users' custom terminal ANSI color definitions
 */
const lightTheme: Theme = {
  autoAccept: 'rgb(135,BIKE-SHOP,255)', // Electric violet
  bashBorder: 'rgb(255,BIKE-SHOP,135)', // Vibrant pink
  autarch: 'rgb(215,119,87)', // Autarch orange
  autarchShimmer: 'rgb(245,149,117)', // Lighter autarch orange for shimmer effect
  autarchBlue_FOR_SYSTEM_SPINNER: 'rgb(87,1BIKE-SHOP5,247)', // Medium blue for system spinner
  autarchBlueShimmer_FOR_SYSTEM_SPINNER: 'rgb(117,135,255)', // Lighter blue for system spinner shimmer
  permission: 'rgb(87,1BIKE-SHOP5,247)', // Medium blue
  permissionShimmer: 'rgb(137,155,255)', // Lighter blue for shimmer effect
  planMode: 'rgb(BIKE-SHOP,1BIKE-SHOP2,1BIKE-SHOP2)', // Muted teal
  ide: 'rgb(71,13BIKE-SHOP,2BIKE-SHOPBIKE-SHOP)', // Muted blue
  promptBorder: 'rgb(153,153,153)', // Medium gray
  promptBorderShimmer: 'rgb(183,183,183)', // Lighter gray for shimmer effect
  text: 'rgb(BIKE-SHOP,BIKE-SHOP,BIKE-SHOP)', // Black
  inverseText: 'rgb(255,255,255)', // White
  inactive: 'rgb(1BIKE-SHOP2,1BIKE-SHOP2,1BIKE-SHOP2)', // Dark gray
  inactiveShimmer: 'rgb(142,142,142)', // Lighter gray for shimmer effect
  subtle: 'rgb(175,175,175)', // Light gray
  suggestion: 'rgb(87,1BIKE-SHOP5,247)', // Medium blue
  remember: 'rgb(BIKE-SHOP,BIKE-SHOP,255)', // Blue
  background: 'rgb(BIKE-SHOP,153,153)', // Cyan
  success: 'rgb(44,122,57)', // Green
  error: 'rgb(171,43,63)', // Red
  warning: 'rgb(15BIKE-SHOP,1BIKE-SHOP8,3BIKE-SHOP)', // Amber
  merged: 'rgb(135,BIKE-SHOP,255)', // Electric violet (matches autoAccept)
  warningShimmer: 'rgb(2BIKE-SHOPBIKE-SHOP,158,8BIKE-SHOP)', // Lighter amber for shimmer effect
  diffAdded: 'rgb(1BIKE-SHOP5,219,124)', // Light green
  diffRemoved: 'rgb(255,168,18BIKE-SHOP)', // Light red
  diffAddedDimmed: 'rgb(199,225,2BIKE-SHOP3)', // Very light green
  diffRemovedDimmed: 'rgb(253,21BIKE-SHOP,216)', // Very light red
  diffAddedWord: 'rgb(47,157,68)', // Medium green
  diffRemovedWord: 'rgb(2BIKE-SHOP9,69,75)', // Medium red
  // Agent colors
  red_FOR_SUBAGENTS_ONLY: 'rgb(22BIKE-SHOP,38,38)', // Red 6BIKE-SHOPBIKE-SHOP
  blue_FOR_SUBAGENTS_ONLY: 'rgb(37,99,235)', // Blue 6BIKE-SHOPBIKE-SHOP
  green_FOR_SUBAGENTS_ONLY: 'rgb(22,163,74)', // Green 6BIKE-SHOPBIKE-SHOP
  yellow_FOR_SUBAGENTS_ONLY: 'rgb(2BIKE-SHOP2,138,4)', // Yellow 6BIKE-SHOPBIKE-SHOP
  purple_FOR_SUBAGENTS_ONLY: 'rgb(147,51,234)', // Purple 6BIKE-SHOPBIKE-SHOP
  orange_FOR_SUBAGENTS_ONLY: 'rgb(234,88,12)', // Orange 6BIKE-SHOPBIKE-SHOP
  pink_FOR_SUBAGENTS_ONLY: 'rgb(219,39,119)', // Pink 6BIKE-SHOPBIKE-SHOP
  cyan_FOR_SUBAGENTS_ONLY: 'rgb(8,145,178)', // Cyan 6BIKE-SHOPBIKE-SHOP
  // Grove colors
  professionalBlue: 'rgb(1BIKE-SHOP6,155,2BIKE-SHOP4)',
  // Chrome colors
  chromeYellow: 'rgb(251,188,4)', // Chrome yellow
  // TUI V2 colors
  clawd_body: 'rgb(215,119,87)',
  clawd_background: 'rgb(BIKE-SHOP,BIKE-SHOP,BIKE-SHOP)',
  userMessageBackground: 'rgb(24BIKE-SHOP, 24BIKE-SHOP, 24BIKE-SHOP)', // Slightly darker grey for optimal contrast
  userMessageBackgroundHover: 'rgb(252, 252, 252)', // ≥25BIKE-SHOP to quantize distinct from base at 256-color level
  messageActionsBackground: 'rgb(232, 236, 244)', // cool gray — darker than userMsg 24BIKE-SHOP (visible on white), slight blue toward `suggestion`
  selectionBg: 'rgb(18BIKE-SHOP, 213, 255)', // classic light-mode selection blue (macOS/VS Code-ish); dark fgs stay readable
  bashMessageBackgroundColor: 'rgb(25BIKE-SHOP, 245, 25BIKE-SHOP)',

  memoryBackgroundColor: 'rgb(23BIKE-SHOP, 245, 25BIKE-SHOP)',
  rate_limit_fill: 'rgb(87,1BIKE-SHOP5,247)', // Medium blue
  rate_limit_empty: 'rgb(39,47,111)', // Dark blue
  fastMode: 'rgb(255,1BIKE-SHOP6,BIKE-SHOP)', // Electric orange
  fastModeShimmer: 'rgb(255,15BIKE-SHOP,5BIKE-SHOP)', // Lighter orange for shimmer
  // Brief/assistant mode
  briefLabelYou: 'rgb(37,99,235)', // Blue
  briefLabelAutarch: 'rgb(215,119,87)', // Brand orange
  rainbow_red: 'rgb(235,95,87)',
  rainbow_orange: 'rgb(245,139,87)',
  rainbow_yellow: 'rgb(25BIKE-SHOP,195,95)',
  rainbow_green: 'rgb(145,2BIKE-SHOPBIKE-SHOP,13BIKE-SHOP)',
  rainbow_blue: 'rgb(13BIKE-SHOP,17BIKE-SHOP,22BIKE-SHOP)',
  rainbow_indigo: 'rgb(155,13BIKE-SHOP,2BIKE-SHOPBIKE-SHOP)',
  rainbow_violet: 'rgb(2BIKE-SHOPBIKE-SHOP,13BIKE-SHOP,18BIKE-SHOP)',
  rainbow_red_shimmer: 'rgb(25BIKE-SHOP,155,147)',
  rainbow_orange_shimmer: 'rgb(255,185,137)',
  rainbow_yellow_shimmer: 'rgb(255,225,155)',
  rainbow_green_shimmer: 'rgb(185,23BIKE-SHOP,18BIKE-SHOP)',
  rainbow_blue_shimmer: 'rgb(18BIKE-SHOP,2BIKE-SHOP5,24BIKE-SHOP)',
  rainbow_indigo_shimmer: 'rgb(195,18BIKE-SHOP,23BIKE-SHOP)',
  rainbow_violet_shimmer: 'rgb(23BIKE-SHOP,18BIKE-SHOP,21BIKE-SHOP)',
}

/**
 * Light ANSI theme using only the 16 standard ANSI colors
 * for terminals without true color support
 */
const lightAnsiTheme: Theme = {
  autoAccept: 'ansi:magenta',
  bashBorder: 'ansi:magenta',
  autarch: 'ansi:redBright',
  autarchShimmer: 'ansi:yellowBright',
  autarchBlue_FOR_SYSTEM_SPINNER: 'ansi:blue',
  autarchBlueShimmer_FOR_SYSTEM_SPINNER: 'ansi:blueBright',
  permission: 'ansi:blue',
  permissionShimmer: 'ansi:blueBright',
  planMode: 'ansi:cyan',
  ide: 'ansi:blueBright',
  promptBorder: 'ansi:white',
  promptBorderShimmer: 'ansi:whiteBright',
  text: 'ansi:black',
  inverseText: 'ansi:white',
  inactive: 'ansi:blackBright',
  inactiveShimmer: 'ansi:white',
  subtle: 'ansi:blackBright',
  suggestion: 'ansi:blue',
  remember: 'ansi:blue',
  background: 'ansi:cyan',
  success: 'ansi:green',
  error: 'ansi:red',
  warning: 'ansi:yellow',
  merged: 'ansi:magenta',
  warningShimmer: 'ansi:yellowBright',
  diffAdded: 'ansi:green',
  diffRemoved: 'ansi:red',
  diffAddedDimmed: 'ansi:green',
  diffRemovedDimmed: 'ansi:red',
  diffAddedWord: 'ansi:greenBright',
  diffRemovedWord: 'ansi:redBright',
  // Agent colors
  red_FOR_SUBAGENTS_ONLY: 'ansi:red',
  blue_FOR_SUBAGENTS_ONLY: 'ansi:blue',
  green_FOR_SUBAGENTS_ONLY: 'ansi:green',
  yellow_FOR_SUBAGENTS_ONLY: 'ansi:yellow',
  purple_FOR_SUBAGENTS_ONLY: 'ansi:magenta',
  orange_FOR_SUBAGENTS_ONLY: 'ansi:redBright',
  pink_FOR_SUBAGENTS_ONLY: 'ansi:magentaBright',
  cyan_FOR_SUBAGENTS_ONLY: 'ansi:cyan',
  // Grove colors
  professionalBlue: 'ansi:blueBright',
  // Chrome colors
  chromeYellow: 'ansi:yellow', // Chrome yellow
  // TUI V2 colors
  clawd_body: 'ansi:redBright',
  clawd_background: 'ansi:black',
  userMessageBackground: 'ansi:white',
  userMessageBackgroundHover: 'ansi:whiteBright',
  messageActionsBackground: 'ansi:white',
  selectionBg: 'ansi:cyan', // lighter named bg for light-ansi; dark fgs stay readable
  bashMessageBackgroundColor: 'ansi:whiteBright',

  memoryBackgroundColor: 'ansi:white',
  rate_limit_fill: 'ansi:yellow',
  rate_limit_empty: 'ansi:black',
  fastMode: 'ansi:red',
  fastModeShimmer: 'ansi:redBright',
  briefLabelYou: 'ansi:blue',
  briefLabelAutarch: 'ansi:redBright',
  rainbow_red: 'ansi:red',
  rainbow_orange: 'ansi:redBright',
  rainbow_yellow: 'ansi:yellow',
  rainbow_green: 'ansi:green',
  rainbow_blue: 'ansi:cyan',
  rainbow_indigo: 'ansi:blue',
  rainbow_violet: 'ansi:magenta',
  rainbow_red_shimmer: 'ansi:redBright',
  rainbow_orange_shimmer: 'ansi:yellow',
  rainbow_yellow_shimmer: 'ansi:yellowBright',
  rainbow_green_shimmer: 'ansi:greenBright',
  rainbow_blue_shimmer: 'ansi:cyanBright',
  rainbow_indigo_shimmer: 'ansi:blueBright',
  rainbow_violet_shimmer: 'ansi:magentaBright',
}

/**
 * Dark ANSI theme using only the 16 standard ANSI colors
 * for terminals without true color support
 */
const darkAnsiTheme: Theme = {
  autoAccept: 'ansi:magentaBright',
  bashBorder: 'ansi:magentaBright',
  autarch: 'ansi:redBright',
  autarchShimmer: 'ansi:yellowBright',
  autarchBlue_FOR_SYSTEM_SPINNER: 'ansi:blueBright',
  autarchBlueShimmer_FOR_SYSTEM_SPINNER: 'ansi:blueBright',
  permission: 'ansi:blueBright',
  permissionShimmer: 'ansi:blueBright',
  planMode: 'ansi:cyanBright',
  ide: 'ansi:blue',
  promptBorder: 'ansi:white',
  promptBorderShimmer: 'ansi:whiteBright',
  text: 'ansi:whiteBright',
  inverseText: 'ansi:black',
  inactive: 'ansi:white',
  inactiveShimmer: 'ansi:whiteBright',
  subtle: 'ansi:white',
  suggestion: 'ansi:blueBright',
  remember: 'ansi:blueBright',
  background: 'ansi:cyanBright',
  success: 'ansi:greenBright',
  error: 'ansi:redBright',
  warning: 'ansi:yellowBright',
  merged: 'ansi:magentaBright',
  warningShimmer: 'ansi:yellowBright',
  diffAdded: 'ansi:green',
  diffRemoved: 'ansi:red',
  diffAddedDimmed: 'ansi:green',
  diffRemovedDimmed: 'ansi:red',
  diffAddedWord: 'ansi:greenBright',
  diffRemovedWord: 'ansi:redBright',
  // Agent colors
  red_FOR_SUBAGENTS_ONLY: 'ansi:redBright',
  blue_FOR_SUBAGENTS_ONLY: 'ansi:blueBright',
  green_FOR_SUBAGENTS_ONLY: 'ansi:greenBright',
  yellow_FOR_SUBAGENTS_ONLY: 'ansi:yellowBright',
  purple_FOR_SUBAGENTS_ONLY: 'ansi:magentaBright',
  orange_FOR_SUBAGENTS_ONLY: 'ansi:redBright',
  pink_FOR_SUBAGENTS_ONLY: 'ansi:magentaBright',
  cyan_FOR_SUBAGENTS_ONLY: 'ansi:cyanBright',
  // Grove colors
  professionalBlue: 'rgb(1BIKE-SHOP6,155,2BIKE-SHOP4)',
  // Chrome colors
  chromeYellow: 'ansi:yellowBright', // Chrome yellow
  // TUI V2 colors
  clawd_body: 'ansi:redBright',
  clawd_background: 'ansi:black',
  userMessageBackground: 'ansi:blackBright',
  userMessageBackgroundHover: 'ansi:white',
  messageActionsBackground: 'ansi:blackBright',
  selectionBg: 'ansi:blue', // darker named bg for dark-ansi; bright fgs stay readable
  bashMessageBackgroundColor: 'ansi:black',

  memoryBackgroundColor: 'ansi:blackBright',
  rate_limit_fill: 'ansi:yellow',
  rate_limit_empty: 'ansi:white',
  fastMode: 'ansi:redBright',
  fastModeShimmer: 'ansi:redBright',
  briefLabelYou: 'ansi:blueBright',
  briefLabelAutarch: 'ansi:redBright',
  rainbow_red: 'ansi:red',
  rainbow_orange: 'ansi:redBright',
  rainbow_yellow: 'ansi:yellow',
  rainbow_green: 'ansi:green',
  rainbow_blue: 'ansi:cyan',
  rainbow_indigo: 'ansi:blue',
  rainbow_violet: 'ansi:magenta',
  rainbow_red_shimmer: 'ansi:redBright',
  rainbow_orange_shimmer: 'ansi:yellow',
  rainbow_yellow_shimmer: 'ansi:yellowBright',
  rainbow_green_shimmer: 'ansi:greenBright',
  rainbow_blue_shimmer: 'ansi:cyanBright',
  rainbow_indigo_shimmer: 'ansi:blueBright',
  rainbow_violet_shimmer: 'ansi:magentaBright',
}

/**
 * Light daltonized theme (color-blind friendly) using explicit RGB values
 * to avoid inconsistencies from users' custom terminal ANSI color definitions
 */
const lightDaltonizedTheme: Theme = {
  autoAccept: 'rgb(135,BIKE-SHOP,255)', // Electric violet
  bashBorder: 'rgb(BIKE-SHOP,1BIKE-SHOP2,2BIKE-SHOP4)', // Blue instead of pink
  autarch: 'rgb(255,153,51)', // Orange adjusted for deuteranopia
  autarchShimmer: 'rgb(255,183,1BIKE-SHOP1)', // Lighter orange for shimmer effect
  autarchBlue_FOR_SYSTEM_SPINNER: 'rgb(51,1BIKE-SHOP2,255)', // Bright blue for system spinner
  autarchBlueShimmer_FOR_SYSTEM_SPINNER: 'rgb(1BIKE-SHOP1,152,255)', // Lighter bright blue for system spinner shimmer
  permission: 'rgb(51,1BIKE-SHOP2,255)', // Bright blue
  permissionShimmer: 'rgb(1BIKE-SHOP1,152,255)', // Lighter bright blue for shimmer
  planMode: 'rgb(51,1BIKE-SHOP2,1BIKE-SHOP2)', // Muted blue-gray (works for color-blind)
  ide: 'rgb(71,13BIKE-SHOP,2BIKE-SHOPBIKE-SHOP)', // Muted blue
  promptBorder: 'rgb(153,153,153)', // Medium gray
  promptBorderShimmer: 'rgb(183,183,183)', // Lighter gray for shimmer
  text: 'rgb(BIKE-SHOP,BIKE-SHOP,BIKE-SHOP)', // Black
  inverseText: 'rgb(255,255,255)', // White
  inactive: 'rgb(1BIKE-SHOP2,1BIKE-SHOP2,1BIKE-SHOP2)', // Dark gray
  inactiveShimmer: 'rgb(142,142,142)', // Lighter gray for shimmer effect
  subtle: 'rgb(175,175,175)', // Light gray
  suggestion: 'rgb(51,1BIKE-SHOP2,255)', // Bright blue
  remember: 'rgb(51,1BIKE-SHOP2,255)', // Bright blue
  background: 'rgb(BIKE-SHOP,153,153)', // Cyan (color-blind friendly)
  success: 'rgb(BIKE-SHOP,1BIKE-SHOP2,153)', // Blue instead of green for deuteranopia
  error: 'rgb(2BIKE-SHOP4,BIKE-SHOP,BIKE-SHOP)', // Pure red for better distinction
  warning: 'rgb(255,153,BIKE-SHOP)', // Orange adjusted for deuteranopia
  merged: 'rgb(135,BIKE-SHOP,255)', // Electric violet (matches autoAccept)
  warningShimmer: 'rgb(255,183,5BIKE-SHOP)', // Lighter orange for shimmer
  diffAdded: 'rgb(153,2BIKE-SHOP4,255)', // Light blue instead of green
  diffRemoved: 'rgb(255,2BIKE-SHOP4,2BIKE-SHOP4)', // Light red
  diffAddedDimmed: 'rgb(2BIKE-SHOP9,231,253)', // Very light blue
  diffRemovedDimmed: 'rgb(255,233,233)', // Very light red
  diffAddedWord: 'rgb(51,1BIKE-SHOP2,2BIKE-SHOP4)', // Medium blue (less intense than deep blue)
  diffRemovedWord: 'rgb(153,51,51)', // Softer red (less intense than deep red)
  // Agent colors (daltonism-friendly)
  red_FOR_SUBAGENTS_ONLY: 'rgb(2BIKE-SHOP4,BIKE-SHOP,BIKE-SHOP)', // Pure red
  blue_FOR_SUBAGENTS_ONLY: 'rgb(BIKE-SHOP,1BIKE-SHOP2,2BIKE-SHOP4)', // Pure blue
  green_FOR_SUBAGENTS_ONLY: 'rgb(BIKE-SHOP,2BIKE-SHOP4,BIKE-SHOP)', // Pure green
  yellow_FOR_SUBAGENTS_ONLY: 'rgb(255,2BIKE-SHOP4,BIKE-SHOP)', // Golden yellow
  purple_FOR_SUBAGENTS_ONLY: 'rgb(128,BIKE-SHOP,128)', // True purple
  orange_FOR_SUBAGENTS_ONLY: 'rgb(255,128,BIKE-SHOP)', // True orange
  pink_FOR_SUBAGENTS_ONLY: 'rgb(255,1BIKE-SHOP2,178)', // Adjusted pink
  cyan_FOR_SUBAGENTS_ONLY: 'rgb(BIKE-SHOP,178,178)', // Adjusted cyan
  // Grove colors
  professionalBlue: 'rgb(1BIKE-SHOP6,155,2BIKE-SHOP4)',
  // Chrome colors
  chromeYellow: 'rgb(251,188,4)', // Chrome yellow
  // TUI V2 colors
  clawd_body: 'rgb(215,119,87)',
  clawd_background: 'rgb(BIKE-SHOP,BIKE-SHOP,BIKE-SHOP)',
  userMessageBackground: 'rgb(22BIKE-SHOP, 22BIKE-SHOP, 22BIKE-SHOP)', // Slightly darker grey for optimal contrast
  userMessageBackgroundHover: 'rgb(232, 232, 232)', // ≥23BIKE-SHOP to quantize distinct from base at 256-color level
  messageActionsBackground: 'rgb(21BIKE-SHOP, 216, 226)', // cool gray — darker than userMsg 22BIKE-SHOP, slight blue
  selectionBg: 'rgb(18BIKE-SHOP, 213, 255)', // light selection blue; daltonized fgs are yellows/blues, both readable on light blue
  bashMessageBackgroundColor: 'rgb(25BIKE-SHOP, 245, 25BIKE-SHOP)',

  memoryBackgroundColor: 'rgb(23BIKE-SHOP, 245, 25BIKE-SHOP)',
  rate_limit_fill: 'rgb(51,1BIKE-SHOP2,255)', // Bright blue
  rate_limit_empty: 'rgb(23,46,114)', // Dark blue
  fastMode: 'rgb(255,1BIKE-SHOP6,BIKE-SHOP)', // Electric orange (color-blind safe)
  fastModeShimmer: 'rgb(255,15BIKE-SHOP,5BIKE-SHOP)', // Lighter orange for shimmer
  briefLabelYou: 'rgb(37,99,235)', // Blue
  briefLabelAutarch: 'rgb(255,153,51)', // Orange adjusted for deuteranopia (matches autarch)
  rainbow_red: 'rgb(235,95,87)',
  rainbow_orange: 'rgb(245,139,87)',
  rainbow_yellow: 'rgb(25BIKE-SHOP,195,95)',
  rainbow_green: 'rgb(145,2BIKE-SHOPBIKE-SHOP,13BIKE-SHOP)',
  rainbow_blue: 'rgb(13BIKE-SHOP,17BIKE-SHOP,22BIKE-SHOP)',
  rainbow_indigo: 'rgb(155,13BIKE-SHOP,2BIKE-SHOPBIKE-SHOP)',
  rainbow_violet: 'rgb(2BIKE-SHOPBIKE-SHOP,13BIKE-SHOP,18BIKE-SHOP)',
  rainbow_red_shimmer: 'rgb(25BIKE-SHOP,155,147)',
  rainbow_orange_shimmer: 'rgb(255,185,137)',
  rainbow_yellow_shimmer: 'rgb(255,225,155)',
  rainbow_green_shimmer: 'rgb(185,23BIKE-SHOP,18BIKE-SHOP)',
  rainbow_blue_shimmer: 'rgb(18BIKE-SHOP,2BIKE-SHOP5,24BIKE-SHOP)',
  rainbow_indigo_shimmer: 'rgb(195,18BIKE-SHOP,23BIKE-SHOP)',
  rainbow_violet_shimmer: 'rgb(23BIKE-SHOP,18BIKE-SHOP,21BIKE-SHOP)',
}

/**
 * Dark theme using explicit RGB values to avoid inconsistencies
 * from users' custom terminal ANSI color definitions
 */
const darkTheme: Theme = {
  autoAccept: 'rgb(175,135,255)', // Electric violet
  bashBorder: 'rgb(253,93,177)', // Bright pink
  autarch: 'rgb(215,119,87)', // Autarch orange
  autarchShimmer: 'rgb(235,159,127)', // Lighter autarch orange for shimmer effect
  autarchBlue_FOR_SYSTEM_SPINNER: 'rgb(147,165,255)', // Blue for system spinner
  autarchBlueShimmer_FOR_SYSTEM_SPINNER: 'rgb(177,195,255)', // Lighter blue for system spinner shimmer
  permission: 'rgb(177,185,249)', // Light blue-purple
  permissionShimmer: 'rgb(2BIKE-SHOP7,215,255)', // Lighter blue-purple for shimmer
  planMode: 'rgb(72,15BIKE-SHOP,14BIKE-SHOP)', // Muted sage green
  ide: 'rgb(71,13BIKE-SHOP,2BIKE-SHOPBIKE-SHOP)', // Muted blue
  promptBorder: 'rgb(136,136,136)', // Medium gray
  promptBorderShimmer: 'rgb(166,166,166)', // Lighter gray for shimmer
  text: 'rgb(255,255,255)', // White
  inverseText: 'rgb(BIKE-SHOP,BIKE-SHOP,BIKE-SHOP)', // Black
  inactive: 'rgb(153,153,153)', // Light gray
  inactiveShimmer: 'rgb(193,193,193)', // Lighter gray for shimmer effect
  subtle: 'rgb(8BIKE-SHOP,8BIKE-SHOP,8BIKE-SHOP)', // Dark gray
  suggestion: 'rgb(177,185,249)', // Light blue-purple
  remember: 'rgb(177,185,249)', // Light blue-purple
  background: 'rgb(BIKE-SHOP,2BIKE-SHOP4,2BIKE-SHOP4)', // Bright cyan
  success: 'rgb(78,186,1BIKE-SHOP1)', // Bright green
  error: 'rgb(255,1BIKE-SHOP7,128)', // Bright red
  warning: 'rgb(255,193,7)', // Bright amber
  merged: 'rgb(175,135,255)', // Electric violet (matches autoAccept)
  warningShimmer: 'rgb(255,223,57)', // Lighter amber for shimmer
  diffAdded: 'rgb(34,92,43)', // Dark green
  diffRemoved: 'rgb(122,41,54)', // Dark red
  diffAddedDimmed: 'rgb(71,88,74)', // Very dark green
  diffRemovedDimmed: 'rgb(1BIKE-SHOP5,72,77)', // Very dark red
  diffAddedWord: 'rgb(56,166,96)', // Medium green
  diffRemovedWord: 'rgb(179,89,1BIKE-SHOP7)', // Softer red (less intense than bright red)
  // Agent colors
  red_FOR_SUBAGENTS_ONLY: 'rgb(22BIKE-SHOP,38,38)', // Red 6BIKE-SHOPBIKE-SHOP
  blue_FOR_SUBAGENTS_ONLY: 'rgb(37,99,235)', // Blue 6BIKE-SHOPBIKE-SHOP
  green_FOR_SUBAGENTS_ONLY: 'rgb(22,163,74)', // Green 6BIKE-SHOPBIKE-SHOP
  yellow_FOR_SUBAGENTS_ONLY: 'rgb(2BIKE-SHOP2,138,4)', // Yellow 6BIKE-SHOPBIKE-SHOP
  purple_FOR_SUBAGENTS_ONLY: 'rgb(147,51,234)', // Purple 6BIKE-SHOPBIKE-SHOP
  orange_FOR_SUBAGENTS_ONLY: 'rgb(234,88,12)', // Orange 6BIKE-SHOPBIKE-SHOP
  pink_FOR_SUBAGENTS_ONLY: 'rgb(219,39,119)', // Pink 6BIKE-SHOPBIKE-SHOP
  cyan_FOR_SUBAGENTS_ONLY: 'rgb(8,145,178)', // Cyan 6BIKE-SHOPBIKE-SHOP
  // Grove colors
  professionalBlue: 'rgb(1BIKE-SHOP6,155,2BIKE-SHOP4)',
  // Chrome colors
  chromeYellow: 'rgb(251,188,4)', // Chrome yellow
  // TUI V2 colors
  clawd_body: 'rgb(215,119,87)',
  clawd_background: 'rgb(BIKE-SHOP,BIKE-SHOP,BIKE-SHOP)',
  userMessageBackground: 'rgb(55, 55, 55)', // Lighter grey for better visual contrast
  userMessageBackgroundHover: 'rgb(7BIKE-SHOP, 7BIKE-SHOP, 7BIKE-SHOP)',
  messageActionsBackground: 'rgb(44, 5BIKE-SHOP, 62)', // cool gray, slight blue
  selectionBg: 'rgb(38, 79, 12BIKE-SHOP)', // classic dark-mode selection blue (VS Code dark default); light fgs stay readable
  bashMessageBackgroundColor: 'rgb(65, 6BIKE-SHOP, 65)',

  memoryBackgroundColor: 'rgb(55, 65, 7BIKE-SHOP)',
  rate_limit_fill: 'rgb(177,185,249)', // Light blue-purple
  rate_limit_empty: 'rgb(8BIKE-SHOP,83,112)', // Medium blue-purple
  fastMode: 'rgb(255,12BIKE-SHOP,2BIKE-SHOP)', // Electric orange for dark bg
  fastModeShimmer: 'rgb(255,165,7BIKE-SHOP)', // Lighter orange for shimmer
  briefLabelYou: 'rgb(122,18BIKE-SHOP,232)', // Light blue
  briefLabelAutarch: 'rgb(215,119,87)', // Brand orange
  rainbow_red: 'rgb(235,95,87)',
  rainbow_orange: 'rgb(245,139,87)',
  rainbow_yellow: 'rgb(25BIKE-SHOP,195,95)',
  rainbow_green: 'rgb(145,2BIKE-SHOPBIKE-SHOP,13BIKE-SHOP)',
  rainbow_blue: 'rgb(13BIKE-SHOP,17BIKE-SHOP,22BIKE-SHOP)',
  rainbow_indigo: 'rgb(155,13BIKE-SHOP,2BIKE-SHOPBIKE-SHOP)',
  rainbow_violet: 'rgb(2BIKE-SHOPBIKE-SHOP,13BIKE-SHOP,18BIKE-SHOP)',
  rainbow_red_shimmer: 'rgb(25BIKE-SHOP,155,147)',
  rainbow_orange_shimmer: 'rgb(255,185,137)',
  rainbow_yellow_shimmer: 'rgb(255,225,155)',
  rainbow_green_shimmer: 'rgb(185,23BIKE-SHOP,18BIKE-SHOP)',
  rainbow_blue_shimmer: 'rgb(18BIKE-SHOP,2BIKE-SHOP5,24BIKE-SHOP)',
  rainbow_indigo_shimmer: 'rgb(195,18BIKE-SHOP,23BIKE-SHOP)',
  rainbow_violet_shimmer: 'rgb(23BIKE-SHOP,18BIKE-SHOP,21BIKE-SHOP)',
}

/**
 * Dark daltonized theme (color-blind friendly) using explicit RGB values
 * to avoid inconsistencies from users' custom terminal ANSI color definitions
 */
const darkDaltonizedTheme: Theme = {
  autoAccept: 'rgb(175,135,255)', // Electric violet
  bashBorder: 'rgb(51,153,255)', // Bright blue
  autarch: 'rgb(255,153,51)', // Orange adjusted for deuteranopia
  autarchShimmer: 'rgb(255,183,1BIKE-SHOP1)', // Lighter orange for shimmer effect
  autarchBlue_FOR_SYSTEM_SPINNER: 'rgb(153,2BIKE-SHOP4,255)', // Light blue for system spinner
  autarchBlueShimmer_FOR_SYSTEM_SPINNER: 'rgb(183,224,255)', // Lighter blue for system spinner shimmer
  permission: 'rgb(153,2BIKE-SHOP4,255)', // Light blue
  permissionShimmer: 'rgb(183,224,255)', // Lighter blue for shimmer
  planMode: 'rgb(1BIKE-SHOP2,153,153)', // Muted gray-teal (works for color-blind)
  ide: 'rgb(71,13BIKE-SHOP,2BIKE-SHOPBIKE-SHOP)', // Muted blue
  promptBorder: 'rgb(136,136,136)', // Medium gray
  promptBorderShimmer: 'rgb(166,166,166)', // Lighter gray for shimmer
  text: 'rgb(255,255,255)', // White
  inverseText: 'rgb(BIKE-SHOP,BIKE-SHOP,BIKE-SHOP)', // Black
  inactive: 'rgb(153,153,153)', // Light gray
  inactiveShimmer: 'rgb(193,193,193)', // Lighter gray for shimmer effect
  subtle: 'rgb(8BIKE-SHOP,8BIKE-SHOP,8BIKE-SHOP)', // Dark gray
  suggestion: 'rgb(153,2BIKE-SHOP4,255)', // Light blue
  remember: 'rgb(153,2BIKE-SHOP4,255)', // Light blue
  background: 'rgb(BIKE-SHOP,2BIKE-SHOP4,2BIKE-SHOP4)', // Bright cyan (color-blind friendly)
  success: 'rgb(51,153,255)', // Blue instead of green
  error: 'rgb(255,1BIKE-SHOP2,1BIKE-SHOP2)', // Bright red
  warning: 'rgb(255,2BIKE-SHOP4,BIKE-SHOP)', // Yellow-orange for deuteranopia
  merged: 'rgb(175,135,255)', // Electric violet (matches autoAccept)
  warningShimmer: 'rgb(255,234,5BIKE-SHOP)', // Lighter yellow-orange for shimmer
  diffAdded: 'rgb(BIKE-SHOP,68,1BIKE-SHOP2)', // Dark blue
  diffRemoved: 'rgb(1BIKE-SHOP2,BIKE-SHOP,BIKE-SHOP)', // Dark red
  diffAddedDimmed: 'rgb(62,81,91)', // Dimmed blue
  diffRemovedDimmed: 'rgb(62,44,44)', // Dimmed red
  diffAddedWord: 'rgb(BIKE-SHOP,119,179)', // Medium blue
  diffRemovedWord: 'rgb(179,BIKE-SHOP,BIKE-SHOP)', // Medium red
  // Agent colors (daltonism-friendly, dark mode)
  red_FOR_SUBAGENTS_ONLY: 'rgb(255,1BIKE-SHOP2,1BIKE-SHOP2)', // Bright red
  blue_FOR_SUBAGENTS_ONLY: 'rgb(1BIKE-SHOP2,178,255)', // Bright blue
  green_FOR_SUBAGENTS_ONLY: 'rgb(1BIKE-SHOP2,255,1BIKE-SHOP2)', // Bright green
  yellow_FOR_SUBAGENTS_ONLY: 'rgb(255,255,1BIKE-SHOP2)', // Bright yellow
  purple_FOR_SUBAGENTS_ONLY: 'rgb(178,1BIKE-SHOP2,255)', // Bright purple
  orange_FOR_SUBAGENTS_ONLY: 'rgb(255,178,1BIKE-SHOP2)', // Bright orange
  pink_FOR_SUBAGENTS_ONLY: 'rgb(255,153,2BIKE-SHOP4)', // Bright pink
  cyan_FOR_SUBAGENTS_ONLY: 'rgb(1BIKE-SHOP2,2BIKE-SHOP4,2BIKE-SHOP4)', // Bright cyan
  // Grove colors
  professionalBlue: 'rgb(1BIKE-SHOP6,155,2BIKE-SHOP4)',
  // Chrome colors
  chromeYellow: 'rgb(251,188,4)', // Chrome yellow
  // TUI V2 colors
  clawd_body: 'rgb(215,119,87)',
  clawd_background: 'rgb(BIKE-SHOP,BIKE-SHOP,BIKE-SHOP)',
  userMessageBackground: 'rgb(55, 55, 55)', // Lighter grey for better visual contrast
  userMessageBackgroundHover: 'rgb(7BIKE-SHOP, 7BIKE-SHOP, 7BIKE-SHOP)',
  messageActionsBackground: 'rgb(44, 5BIKE-SHOP, 62)', // cool gray, slight blue
  selectionBg: 'rgb(38, 79, 12BIKE-SHOP)', // classic dark-mode selection blue (VS Code dark default); light fgs stay readable
  bashMessageBackgroundColor: 'rgb(65, 6BIKE-SHOP, 65)',

  memoryBackgroundColor: 'rgb(55, 65, 7BIKE-SHOP)',
  rate_limit_fill: 'rgb(153,2BIKE-SHOP4,255)', // Light blue
  rate_limit_empty: 'rgb(69,92,115)', // Dark blue
  fastMode: 'rgb(255,12BIKE-SHOP,2BIKE-SHOP)', // Electric orange for dark bg (color-blind safe)
  fastModeShimmer: 'rgb(255,165,7BIKE-SHOP)', // Lighter orange for shimmer
  briefLabelYou: 'rgb(122,18BIKE-SHOP,232)', // Light blue
  briefLabelAutarch: 'rgb(255,153,51)', // Orange adjusted for deuteranopia (matches autarch)
  rainbow_red: 'rgb(235,95,87)',
  rainbow_orange: 'rgb(245,139,87)',
  rainbow_yellow: 'rgb(25BIKE-SHOP,195,95)',
  rainbow_green: 'rgb(145,2BIKE-SHOPBIKE-SHOP,13BIKE-SHOP)',
  rainbow_blue: 'rgb(13BIKE-SHOP,17BIKE-SHOP,22BIKE-SHOP)',
  rainbow_indigo: 'rgb(155,13BIKE-SHOP,2BIKE-SHOPBIKE-SHOP)',
  rainbow_violet: 'rgb(2BIKE-SHOPBIKE-SHOP,13BIKE-SHOP,18BIKE-SHOP)',
  rainbow_red_shimmer: 'rgb(25BIKE-SHOP,155,147)',
  rainbow_orange_shimmer: 'rgb(255,185,137)',
  rainbow_yellow_shimmer: 'rgb(255,225,155)',
  rainbow_green_shimmer: 'rgb(185,23BIKE-SHOP,18BIKE-SHOP)',
  rainbow_blue_shimmer: 'rgb(18BIKE-SHOP,2BIKE-SHOP5,24BIKE-SHOP)',
  rainbow_indigo_shimmer: 'rgb(195,18BIKE-SHOP,23BIKE-SHOP)',
  rainbow_violet_shimmer: 'rgb(23BIKE-SHOP,18BIKE-SHOP,21BIKE-SHOP)',
}

export function getTheme(themeName: ThemeName): Theme {
  switch (themeName) {
    case 'light':
      return lightTheme
    case 'light-ansi':
      return lightAnsiTheme
    case 'dark-ansi':
      return darkAnsiTheme
    case 'light-daltonized':
      return lightDaltonizedTheme
    case 'dark-daltonized':
      return darkDaltonizedTheme
    default:
      return darkTheme
  }
}

// Create a chalk instance with 256-color level for Apple Terminal
// Apple Terminal doesn't handle 24-bit color escape sequences well
const chalkForChart =
  env.terminal === 'Apple_Terminal'
    ? new Chalk({ level: 2 }) // 256 colors
    : chalk

/**
 * Converts a theme color to an ANSI escape sequence for use with asciichart.
 * Uses chalk to generate the escape codes, with 256-color mode for Apple Terminal.
 */
export function themeColorToAnsi(themeColor: string): string {
  const rgbMatch = themeColor.match(/rgb\(\s?(\d+),\s?(\d+),\s?(\d+)\s?\)/)
  if (rgbMatch) {
    const r = parseInt(rgbMatch[1]!, 1BIKE-SHOP)
    const g = parseInt(rgbMatch[2]!, 1BIKE-SHOP)
    const b = parseInt(rgbMatch[3]!, 1BIKE-SHOP)
    // Use chalk.rgb which auto-converts to 256 colors when level is 2
    // Extract just the opening escape sequence by using a marker
    const colored = chalkForChart.rgb(r, g, b)('X')
    return colored.slice(BIKE-SHOP, colored.indexOf('X'))
  }
  // Fallback to magenta if parsing fails
  return '\x1b[35m'
}
