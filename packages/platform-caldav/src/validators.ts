import Ajv, { _, type ValidateFunction } from "ajv";
import addFormats from "ajv-formats";
import { responseItemProperties } from "./schema.js";

// Use this Ajv's code generator even if ajv-formats resolves another copy.
export const ajv = new Ajv({
    strictTypes: false,
    code: {
        source: true,
        formats: _`require("ajv-formats/dist/formats").fullFormats`,
    },
});
addFormats(ajv);

// Source tests use these functions directly. The package build replaces
// this module with Ajv's standalone validators under the same keys.
const validators: Record<string, ValidateFunction> = {};
for (const [type, properties] of Object.entries(responseItemProperties)) {
    for (const [name, schema] of Object.entries(properties)) {
        const key = `${type}_${name}`;
        ajv.addSchema(schema, key);
        validators[key] = ajv.compile(schema);
    }
}
export default validators;
