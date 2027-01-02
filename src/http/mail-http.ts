import { Hono } from "hono";
import { handleMailResource } from "../mcp/mail-resource.ts";
import { readAttachmentConversion } from "../mail/mail-resources.ts";
import { allowMethods, type Authenticated, requireScope, REST } from "../shared/http.ts";

const ID = ":id{[^/%]+}";
const SHA = "[a-f0-9]{64}";
const CONVERSION = `/${ID}/conversions/:part{(?:part|link)_\\d+}/:sha{${SHA}}`;

/** `/api/mail/<id>/…`: the files that `read_messages` and `read_attachment` name. The reads
 * check `mail:read` again. */
export const mailRoutes = new Hono<Authenticated>();

mailRoutes.use(`/${REST}`, requireScope({ all: ["mail:read"] }), allowMethods("GET"));
mailRoutes.all(`/${ID}/:kind{raw|body|text|html}`, (c) =>
  handleMailResource(
    c.req.raw,
    c.env,
    c.var.principal,
    c.req.param("id"),
    c.req.param("kind") as "raw" | "body" | "text" | "html",
  ),
);
mailRoutes.all(`/${ID}/attachments/:attachment{[^/%]+}`, (c) =>
  handleMailResource(
    c.req.raw,
    c.env,
    c.var.principal,
    c.req.param("id"),
    "attachment",
    c.req.param("attachment"),
  ),
);
mailRoutes.all(CONVERSION, (c) => {
  const { id, part, sha } = c.req.param();
  return readAttachmentConversion(c.req.raw, c.env, c.var.principal, id, part, sha);
});
mailRoutes.all(`${CONVERSION}/members/:index{[0-7]}/:member{${SHA}}`, (c) => {
  const { id, part, sha, index, member } = c.req.param();
  return readAttachmentConversion(c.req.raw, c.env, c.var.principal, id, part, sha, {
    index: Number(index),
    sha: member,
  });
});
