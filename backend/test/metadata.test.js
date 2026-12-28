import test from "node:test";
import assert from "node:assert/strict";
import { normalizeDescription } from "../src/description.js";
import { generateMetadata, readMetadataConfig, validateMetadata } from "../src/metadata.js";

const metadata = { title: "Save fails", summary: "The reporter says Save fails.", category: "bug", tags: ["save"] };
const config = { endpoint: "https://example.com/v1/responses", apiKey: "test", model: "gpt-5.6-luna", reasoningEffort: "low" };
test("formatted descriptions retain supported markup but strip executable content and derive text", () => {
  const result = normalizeDescription({ description: "inconsistent", descriptionHtml: '<h2>Save</h2><p><strong>Fails</strong><script>secret()</script><img src=x onerror=evil()><a href="javascript:evil()" onclick="evil()">Help</a></p><ul><li>First</li></ul>' });
  assert.match(result.descriptionHtml, /<strong>Fails<\/strong>/);
  assert.doesNotMatch(result.descriptionHtml, /script|javascript|onclick|onerror|<img/);
  assert.match(result.description, /Save/);
  assert.doesNotMatch(result.description, /inconsistent|secret/);
  assert.equal(normalizeDescription({description:" original "}).description, " original ");
  for (const descriptionHtml of ["<script>x()</script>", "x".repeat(60001), "x".repeat(20001)]) assert.throws(() => normalizeDescription({descriptionHtml}));
});
test("metadata sends only description with strict schema, exact model and low reasoning", async () => {
  let sent;
  const result = await generateMetadata("Save fails", config, async (_url, init) => {
    sent = JSON.parse(init.body);
    assert.equal(init.redirect, "error");
    return Response.json({status:"completed", output:[{type:"message",content:[{type:"output_text",text:JSON.stringify(metadata)}]}]});
  });
  assert.deepEqual(result, metadata);
  assert.equal(sent.model,"gpt-5.6-luna");
  assert.equal(sent.reasoning.effort,"low");
  assert.equal(sent.store,false);
  assert.deepEqual(sent.tools,[]);
  assert.equal(sent.tool_choice,"none");
  assert.equal(sent.parallel_tool_calls,false);
  assert.equal(sent.text.format.strict,true);
  assert.equal(sent.input[0].content[0].text,"Save fails");
});
test("metadata rejects invalid config, failed, incomplete and oversized model responses", async () => {
  assert.equal(readMetadataConfig({}),undefined);
  assert.throws(() => readMetadataConfig({BUGREPORTER_METADATA_API_KEY:"x"}));
  assert.throws(() => readMetadataConfig({BUGREPORTER_METADATA_API_KEY:"x",BUGREPORTER_METADATA_RESPONSES_URL:"http://evil.test/responses"}));
  assert.throws(() => validateMetadata({...metadata,title:"x".repeat(121)}));
  assert.throws(() => validateMetadata({...metadata,tags:["x".repeat(41)]}));
  assert.throws(() => validateMetadata({...metadata,extra:true}));
  for (const response of [new Response("private error",{status:500}),Response.json({status:"incomplete",output:[]}),new Response("x".repeat(65537)),Response.json({output:[{type:"message",content:[{type:"output_text",text:'{"title":"only"}'}]}]})]) {
    await assert.rejects(generateMetadata("Save fails",config,async()=>response));
  }
});
