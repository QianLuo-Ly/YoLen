import { describe, expect, it } from 'vitest';
import { loadDocument, parseOpenApiText, resolvePointer, type ParsedOperation } from './openapi';

/** 在结果里按 method + path 片段找 operation */
function find(opts: ParsedOperation[] | undefined, method: string, urlPart: string) {
  return (opts ?? []).find((o) => o.method === method && o.url.includes(urlPart));
}

describe('loadDocument', () => {
  it('解析 JSON 与 YAML', () => {
    expect(loadDocument('{"a":1}')).toMatchObject({ ok: true, doc: { a: 1 } });
    expect(loadDocument('a: 1\nb: two\n')).toMatchObject({ ok: true, doc: { a: 1, b: 'two' } });
  });

  it('空内容 / 非法格式返回错误', () => {
    expect(loadDocument('   ').ok).toBe(false);
    expect(loadDocument('a: b: c').ok).toBe(false); // 非法 YAML
  });
});

describe('resolvePointer', () => {
  it('解析 JSON Pointer 并支持 ~0/~1 转义', () => {
    const doc = { components: { schemas: { 'a/b': { type: 'string' } } } };
    expect(resolvePointer(doc, '#/components/schemas/a~1b')).toEqual({ type: 'string' });
    expect(resolvePointer(doc, '#/nope')).toBeUndefined();
  });
});

describe('parseOpenApiText - OpenAPI 3.0 JSON', () => {
  const doc = {
    openapi: '3.0.0',
    info: { title: 'Pet API', version: '1.0' },
    servers: [{ url: 'https://api.petstore.com/v1/' }],
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
      parameters: {
        PetId: { name: 'petId', in: 'path', required: true, schema: { type: 'string' } }
      },
      schemas: {
        Pet: {
          type: 'object',
          properties: { id: { type: 'integer' }, name: { type: 'string' } }
        }
      }
    },
    security: [{ bearerAuth: [] }],
    paths: {
      '/pets/{petId}': {
        get: {
          summary: 'Get pet',
          parameters: [{ $ref: '#/components/parameters/PetId' }],
          responses: {}
        },
        put: {
          summary: 'Update pet',
          requestBody: {
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } }
          },
          responses: {}
        }
      },
      '/pets': {
        post: {
          operationId: 'createPet',
          parameters: [{ name: 'tag', in: 'query', schema: { type: 'string' } }],
          requestBody: {
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Pet' } } }
          },
          responses: {}
        }
      }
    }
  };

  const result = parseOpenApiText(JSON.stringify(doc));

  it('解析成功并带上标题', () => {
    expect(result.ok).toBe(true);
    expect(result.title).toBe('Pet API');
    expect(result.operations).toHaveLength(3);
  });

  it('base URL 去尾斜杠 + 路径参数转 {{param}}（$ref 参数被解析）', () => {
    const get = find(result.operations, 'GET', '/pets/');
    expect(get?.url).toBe('https://api.petstore.com/v1/pets/{{petId}}');
    expect(get?.name).toBe('Get pet');
    // 路径参数不重复进 params，且无多余额外头
    expect(get?.params).toEqual([]);
    expect(get?.headers).toEqual([]);
  });

  it('requestBody 的 $ref schema 生成 JSON 示例并带 Content-Type', () => {
    const put = find(result.operations, 'PUT', '/pets/');
    expect(put?.body.type).toBe('json');
    const parsed = JSON.parse(put?.body.content ?? '{}');
    expect(parsed).toEqual({ id: 0, name: 'string' });
    expect(put?.headers).toContainEqual({
      key: 'Content-Type',
      value: 'application/json',
      enabled: true
    });
  });

  it('query 参数进入 params，auth 从 securitySchemes 映射为 bearer', () => {
    const post = find(result.operations, 'POST', '/pets');
    expect(post?.params).toContainEqual({ key: 'tag', value: 'string', enabled: true });
    expect(post?.auth).toEqual({ type: 'bearer', bearer: { token: '' } });
  });
});

describe('parseOpenApiText - 循环引用保护', () => {
  it('自引用 schema 不无限递归（下一层截断为 null）', () => {
    const doc = {
      openapi: '3.0.0',
      info: { title: 'C', version: '1' },
      paths: {
        '/node': {
          post: {
            requestBody: {
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Node' } } }
            },
            responses: {}
          }
        }
      },
      components: {
        schemas: {
          Node: {
            type: 'object',
            properties: { value: { type: 'string' }, next: { $ref: '#/components/schemas/Node' } }
          }
        }
      }
    };
    const res = parseOpenApiText(JSON.stringify(doc));
    expect(res.ok).toBe(true);
    const body = JSON.parse(res.operations?.[0].body.content ?? '{}');
    expect(body.value).toBe('string');
    expect(body.next).toBeNull();
  });
});

describe('parseOpenApiText - Swagger 2.0 YAML', () => {
  const yamlDoc = `
swagger: "2.0"
info:
  title: V2 API
  version: "1.0"
host: api.v2.com
basePath: /api
schemes: [https]
securityDefinitions:
  apiKey:
    type: apiKey
    name: X-API-Key
    in: header
security:
  - apiKey: []
paths:
  /users/{id}:
    get:
      operationId: getUser
      parameters:
        - { name: id, in: path, required: true, type: string }
        - { name: limit, in: query, type: integer }
      responses: {}
    post:
      parameters:
        - name: body
          in: body
          schema: { $ref: '#/definitions/User' }
      responses: {}
definitions:
  User:
    type: object
    properties:
      name: { type: string }
`;

  const result = parseOpenApiText(yamlDoc);

  it('解析成功并拼装 2.0 base URL', () => {
    expect(result.ok).toBe(true);
    expect(find(result.operations, 'GET', '/users/')?.url).toBe(
      'https://api.v2.com/api/users/{{id}}'
    );
  });

  it('2.0 query 参数与 body 参数正确映射', () => {
    const get = find(result.operations, 'GET', '/users/');
    expect(get?.params).toContainEqual({ key: 'limit', value: '0', enabled: true });
    const post = find(result.operations, 'POST', '/users/');
    expect(post?.body.type).toBe('json');
    expect(JSON.parse(post?.body.content ?? '{}')).toEqual({ name: 'string' });
  });

  it('2.0 apiKey 安全方案映射为 apikey（header）', () => {
    expect(find(result.operations, 'GET', '/users/')?.auth).toEqual({
      type: 'apikey',
      apikey: { key: 'X-API-Key', value: '', addTo: 'header' }
    });
  });
});

describe('parseOpenApiText - 2.0 formData', () => {
  it('formData 参数生成 form 请求体', () => {
    const doc = {
      swagger: '2.0',
      info: { title: 'f', version: '1' },
      paths: {
        '/login': {
          post: {
            parameters: [
              { name: 'user', in: 'formData', type: 'string' },
              { name: 'pass', in: 'formData', type: 'string' }
            ],
            consumes: ['application/x-www-form-urlencoded'],
            responses: {}
          }
        }
      }
    };
    const res = parseOpenApiText(JSON.stringify(doc));
    const post = res.operations?.[0];
    expect(post?.body.type).toBe('form');
    expect(post?.body.content).toBe('user=string&pass=string');
    expect(post?.headers).toContainEqual({
      key: 'Content-Type',
      value: 'application/x-www-form-urlencoded',
      enabled: true
    });
  });
});

describe('parseOpenApiText - 错误分支', () => {
  it('无 paths / paths 为空 → ok:false', () => {
    expect(parseOpenApiText('{"openapi":"3.0.0"}').ok).toBe(false);
    expect(parseOpenApiText('{"openapi":"3.0.0","paths":{}}').ok).toBe(false);
  });

  it('缺少版本字段 → ok:false', () => {
    expect(parseOpenApiText('{"info":{"title":"x"},"paths":{"/a":{"get":{}}}}').ok).toBe(false);
  });

  it('非法文本 → ok:false（不抛出）', () => {
    const res = parseOpenApiText('a: b: c');
    expect(res.ok).toBe(false);
    expect(res.error).toBeTruthy();
  });
});
