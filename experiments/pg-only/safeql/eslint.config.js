import safeql from "@ts-safeql/eslint-plugin/config";
import tseslint from "typescript-eslint";
export default tseslint.config(
  { files: ["src/**/*.ts", "src/**/*.js"], languageOptions: { parser: tseslint.parser, parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } } },
  safeql.configs.connections({ databaseUrl: process.env.SAFEQL_URL, overrides: { types: { int8: "number" } }, targets: [{ tag: "sql", transform: "{type}[]" }, { wrapper: { regex: "db\\.(get|all|run)" }, transform: "{type}" }] }),
);
