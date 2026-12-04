// @ts-check
import js from "@eslint/js";
import tseslint from "@typescript-eslint/eslint-plugin";
import tsparser from "@typescript-eslint/parser";

/**
 * The three boundary rules below are the frontend half of goal G8: the island
 * must stay a projection of domain state, deletable without touching anything
 * else. P16 (2026-12-04) names the renderer three.js and the quarantined
 * directory world/scene/. Phaser stays banned so the contract is not weakened.
 *
 * Each is configured before the directory it governs holds any code, because
 * a rule added after the fact only documents violations that already exist.
 * The first two date from Phase 0. The third is the gesture layer's, added
 * while `world/interpreter/` was still empty: decision C9 of the
 * ecosystem-builder proposal calls for it in those words - "the rules stay; a
 * third scoped rule is added for the gesture layer" - and
 * `03-API-AND-FRONTEND.md` section 5 specifies it as covering
 * `world/interpreter/**` "with the same restrictions as the projector".
 */
const SCENE_QUARANTINE = {
  patterns: [
    {
      group: ["phaser", "phaser/*"],
      message:
        "Phaser stays banned (P16, 2026-12-04). The island renderer is three.js, and only " +
        "inside world/. Everything else talks to the projector's plain WorldState.",
    },
    {
      group: ["three", "three/*", "@react-three/*"],
      message:
        "three and @react-three/* may only be imported inside world/. Everything else talks " +
        "to the projector's plain WorldState (P16, 2026-12-04).",
    },
    {
      group: [
        "**/world/scene/*",
        "@/world/scene/*",
        "**/world/phaser/*",
        "@/world/phaser/*",
      ],
      message:
        "world/scene/ is private to the visual layer. Import from world/projector or " +
        "world/types instead, so deleting the scene cannot break the app. world/phaser/ " +
        "stays banned; P16 renamed that directory and did not reopen it.",
    },
  ],
};

const PROJECTOR_PURITY = {
  patterns: [
    {
      group: [
        "phaser",
        "phaser/*",
        "three",
        "three/*",
        "@react-three/*",
        "**/world/scene/*",
        "@/world/scene/*",
        "react",
        "react-dom",
        "next/*",
      ],
      message:
        "world/projector must stay pure: plain data in, plain WorldState out. No React, " +
        "no Phaser, no three.js, no framework - that is what makes it unit-testable " +
        "without a canvas.",
    },
    {
      group: ["@/lib/api/*", "**/lib/api/*"],
      message:
        "world/projector receives DomainState as an argument; it must not fetch anything.",
    },
  ],
};

/**
 * The projector's restrictions exactly, which is what section 5 asks for, with
 * the messages written for what this layer actually does.
 *
 * The interpreter is the gesture path: `interpret(gesture, context) -> Intent[]`.
 * It describes what the user asked for and performs none of it, which is what
 * stops Build Mode turning the island into the source of truth - a dragged
 * building becomes a described `CreateAgent`, and `world/dispatch/` is what
 * turns that into the ordinary `POST` - which the API then authorizes, exactly
 * as it would from any other caller. No layer under `world/` decides what the
 * user is allowed to do. Purity is also what makes "dragging a building from the
 * plaza onto a tile creates an agent there" a unit test rather than a manual
 * click-through.
 *
 * `.tsx` is covered as well as `.ts`, unlike the projector's rule: the
 * quarantine block below ignores `world/**` wholesale, so a `.tsx` file here
 * would otherwise be bound by nothing at all.
 */
const INTERPRETER_PURITY = {
  patterns: [
    {
      group: [
        "phaser",
        "phaser/*",
        "three",
        "three/*",
        "@react-three/*",
        "**/world/scene/*",
        "@/world/scene/*",
        "react",
        "react-dom",
        "next/*",
      ],
      message:
        "world/interpreter must stay pure: a gesture and a context in, Intents out. No " +
        "React, no Phaser, no three.js, no framework - a gesture mapping is a unit test, " +
        "not a click.",
    },
    {
      group: ["@/lib/api/*", "**/lib/api/*"],
      message:
        "world/interpreter describes what the user asked for; it must not perform it. " +
        "world/dispatch is the one layer permitted to import the API client.",
    },
  ],
};

export default [
  {
    ignores: [".next/**", "node_modules/**", "next-env.d.ts", "lib/api/generated/**"],
  },
  js.configs.recommended,
  {
    files: ["**/*.{ts,tsx,mts}"],
    languageOptions: {
      parser: tsparser,
      parserOptions: { ecmaVersion: "latest", sourceType: "module" },
      globals: { console: "readonly", process: "readonly", fetch: "readonly" },
    },
    plugins: { "@typescript-eslint": tseslint },
    rules: {
      ...tseslint.configs.recommended.rules,
      // tsc already resolves every identifier, including DOM and React types
      // that eslint has no way to know about. Leaving no-undef on produces
      // false positives on `RequestInit`, `URL` and `React.ReactNode`, and
      // typescript-eslint documents turning it off for TS files.
      "no-undef": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/consistent-type-imports": "error",
      "no-console": ["warn", { allow: ["warn", "error"] }],
    },
  },
  {
    // Everything except the visual layer itself.
    files: ["**/*.{ts,tsx}"],
    ignores: ["world/**"],
    rules: { "no-restricted-imports": ["error", SCENE_QUARANTINE] },
  },
  {
    files: ["world/projector/**/*.ts"],
    rules: { "no-restricted-imports": ["error", PROJECTOR_PURITY] },
  },
  {
    // Flat config replaces a rule's options rather than merging them, so this
    // block carries every group the interpreter is bound by, not an addition
    // to the one above.
    files: ["world/interpreter/**/*.{ts,tsx}"],
    rules: { "no-restricted-imports": ["error", INTERPRETER_PURITY] },
  },
  {
    files: ["**/*.test.{ts,tsx}", "**/*.config.{ts,mts}"],
    rules: { "no-console": "off" },
  },
];
