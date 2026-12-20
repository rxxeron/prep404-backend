// Catalog (moved from identity): institutions → admission units, degree programs and admission cycles.
// Content owns it because blueprints and exams point at units; identity gets each institution's units as
// catalog.changed, to check learner targets. Dates are never invented: cycles and unit exam dates need an
// official .edu / .ac.bd source.
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { emit, audit } from '../../../packages/platform/src/events.ts';
import { requirePermission, notFound, AppError } from '../../../packages/platform/src/http.ts';
import { CatalogChanged, Topics } from '../../../packages/platform/src/contracts.ts';

const CATALOG_ROLES = ['content_lead', 'admin', 'super_admin'] as const;
const OFFICIAL = /^https:\/\/([a-z0-9-]+\.)+(edu|edu\.bd|ac\.bd|gov\.bd)(:\d+)?(\/|$)/i;   // the host must be official, not just contain it
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Sends the institution's full, current unit list. Consumers replace what they hold for it. */
export async function emitCatalogChanged(q: Queryable, institutionId: string) {
  // the row lock serialises snapshots of one institution, and the revision lets consumers drop a late older one
  const { rows: [i] } = await q.query<any>(`UPDATE institutions SET catalog_revision = catalog_revision + 1 WHERE id = $1
    RETURNING id, code, kind, is_active, catalog_revision`, [institutionId]);
  const { rows: units } = await q.query<any>(`SELECT id, code, is_active FROM admission_units WHERE institution_id = $1 ORDER BY code`, [institutionId]);
  await emit(q, Topics.catalogChanged, institutionId, CatalogChanged.parse({ institutionId: i.id, institutionCode: i.code, institutionKind: i.kind,
    isActive: i.is_active, revision: Number(i.catalog_revision), units: units.map((u) => ({ unitId: u.id, unitCode: u.code, isActive: u.is_active && i.is_active })) }));
}

export function catalog(app: FastifyInstance, deps: { db: Db }) {
  const { db } = deps;
  const instId = async (q: Queryable, code: string) => {
    const { rows: [i] } = await q.query<any>(`SELECT id FROM institutions WHERE code = $1`, [code.toUpperCase()]);
    if (!i) throw notFound('institution'); return i.id as string;
  };

  app.get('/api/v2/catalog/institutions', async (req, reply) => {
    const qp = z.object({
      q: z.string().trim().max(120).optional(),
      medium: z.string().trim().max(24).optional(),
      isCollege: z.enum(['true', 'false']).optional(),
      board: z.string().trim().max(80).optional(),
      limit: z.coerce.number().int().min(1).max(250).default(50),
    }).parse(req.query);

    const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
    const medium = qp.medium?.toLowerCase();

    if (medium === 'english') {
      reply.header('cache-control', 'public, max-age=300');
      const params: unknown[] = [];
      const clauses = ['is_active = true'];
      const board = (qp.board ?? '').toLowerCase();
      if (board.includes('cambridge')) clauses.push('is_cambridge = true');
      else if (board.includes('edexcel')) clauses.push('is_edexcel = true');
      else if (board.includes('ib') || board.includes('baccalaureate')) clauses.push('is_ib = true');
      if (qp.isCollege === 'true') clauses.push('is_college = true');
      else if (qp.isCollege === 'false') clauses.push('is_school = true');

      const q = qp.q ?? '';
      if (q.length >= 2) {
        const pattern = `%${escapeLike(q).split(/\s+/).filter(Boolean).join('%')}%`;
        params.push(pattern);
        clauses.push(`(name ILIKE $${params.length} ESCAPE '\\' OR area ILIKE $${params.length} ESCAPE '\\' OR district ILIKE $${params.length} ESCAPE '\\')`);
      }
      params.push(qp.limit);
      const { rows } = await db.query(
        `SELECT id, name, district, area, institution_type, board_type, is_college, is_school, is_cambridge, is_edexcel, is_ib, website, email
           FROM english_medium_institutions
          WHERE ${clauses.join(' AND ')}
          ORDER BY name ASC
          LIMIT $${params.length}`,
        params,
      );
      return { institutions: rows };
    }

    if (medium === 'hsc' || medium === 'bangla' || qp.isCollege !== undefined) {
      reply.header('cache-control', 'public, max-age=300');
      const params: unknown[] = [];
      const clauses = ['is_active = true'];
      if (qp.isCollege === 'true') clauses.push('(is_college = true OR is_madrasa = true)');
      else if (qp.isCollege === 'false') clauses.push('(is_school = true OR is_madrasa = true)');

      const q = qp.q ?? '';
      let orderClause = 'ORDER BY name_en ASC';
      if (q.length >= 2) {
        if (/^\d+$/.test(q)) {
          params.push(`${escapeLike(q)}%`);
          clauses.push(`eiin ILIKE $${params.length} ESCAPE '\\'`);
        } else {
          const pattern = `%${escapeLike(q).split(/\s+/).filter(Boolean).join('%')}%`;
          const prefixPattern = `${escapeLike(q)}%`;
          const isBangla = /[\u0980-\u09FF]/.test(q);
          params.push(pattern, prefixPattern);
          if (isBangla) {
            clauses.push(`name_bn ILIKE $${params.length - 1} ESCAPE '\\'`);
            orderClause = `ORDER BY (name_bn ILIKE $${params.length} ESCAPE '\\') DESC, name_en ASC`;
          } else {
            clauses.push(`name_en ILIKE $${params.length - 1} ESCAPE '\\'`);
            orderClause = `ORDER BY (name_en ILIKE $${params.length} ESCAPE '\\') DESC, name_en ASC`;
          }
        }
      }
      params.push(qp.limit);
      const { rows } = await db.query(
        `SELECT id, eiin, name_en, name_bn, is_college, is_school, is_madrasa,
                COALESCE(thana_name, '') AS area, COALESCE(district_name, '') AS district
           FROM educational_institutions
          WHERE ${clauses.join(' AND ')}
          ${orderClause}
          LIMIT $${params.length}`,
        params,
      );
      return { institutions: rows };
    }

    reply.header('cache-control', 'public, max-age=300');
    const { rows } = await db.query(`SELECT i.id, i.code, COALESCE(i.slug, lower(i.code)) AS slug, i.name, i.name AS full_name,
        COALESCE(i.short_name, i.code) AS short_name, i.kind, i.logo_url, i.theme, i.website, i.admission_url,
        i.campus, COALESCE(i.campus, 'Dhaka, Bangladesh') AS campus_location,
        i.exam_format_type, COALESCE(i.exam_pattern_summary, '') AS exam_pattern_summary,
        i.theme_gradient_hex, i.accent_color_hex, i.default_department_label,
        coalesce((SELECT json_agg(json_build_object('id', u.id, 'code', u.code, 'short_code', u.code, 'name', u.name, 'examFormat', u.exam_format, 'examDate', u.exam_date,
          'source', u.exam_date_source) ORDER BY u.code) FROM admission_units u WHERE u.institution_id = i.id AND u.is_active), '[]') units,
        coalesce((SELECT json_agg(json_build_object('id', u.id, 'code', u.code, 'short_code', u.code, 'name', u.name) ORDER BY u.code)
          FROM admission_units u WHERE u.institution_id = i.id AND u.is_active), '[]') academic_units,
        coalesce((SELECT json_agg(json_build_object('id', p.id, 'slug', p.slug, 'name', p.name, 'degree', p.degree, 'track', p.track,
          'track_category', COALESCE(p.track_category, p.track), 'academic_unit_id', p.academic_unit_id,
          'durationYears', p.duration_years, 'totalCredits', p.total_credits) ORDER BY p.track, p.name)
          FROM programs p WHERE p.institution_id = i.id AND p.is_active), '[]') programs,
        coalesce((SELECT json_agg(json_build_object('id', c.id, 'label', c.label, 'semester', c.semester,
          'season', COALESCE(c.season, split_part(c.label, ' ', 1)),
          'academic_year', COALESCE(c.academic_year, NULLIF(substring(c.label from '(20[0-9]{2})'), '')::int, EXTRACT(YEAR FROM COALESCE(c.exam_date, c.applications_close, current_date))::int),
          'slot_number', COALESCE(c.slot_number, 1),
          'slot_title', COALESCE(c.slot_title, c.label),
          'applicationsOpen', c.applications_open, 'applicationsClose', c.applications_close,
          'application_deadline', c.applications_close,
          'examDate', c.exam_date, 'exam_date', c.exam_date,
          'exam_time', COALESCE(c.exam_time, ''),
          'applicationFeePaisa', c.application_fee_paisa,
          'application_fee', CASE WHEN c.application_fee_paisa IS NOT NULL THEN 'BDT ' || CASE WHEN mod(c.application_fee_paisa, 100) = 0 THEN (c.application_fee_paisa / 100)::text ELSE to_char(c.application_fee_paisa / 100.0, 'FM9999999999990.00') END ELSE COALESCE(c.application_fee, 'TBA') END,
          'venue', COALESCE(c.venue, ''), 'notes', COALESCE(c.notes, ''), 'status', COALESCE(c.status, 'upcoming'),
          'source', c.source_url, 'requirements', c.requirements, 'questionTypes', c.question_types)
          ORDER BY coalesce(c.slot_number, 1), coalesce(c.applications_close, c.exam_date))
          FROM admission_cycles c WHERE c.institution_id = i.id AND coalesce(c.exam_date, c.applications_close, current_date) >= current_date - 30), '[]') admission_cycles,
        (SELECT count(*)::int FROM blueprints b JOIN admission_units u ON u.id = b.unit_id WHERE u.institution_id = i.id AND b.is_active) AS pattern_count,
        (SELECT count(*)::int FROM exams e WHERE e.institution_code = i.code AND e.status != 'draft') AS exam_count,
        coalesce((SELECT json_agg(json_build_object(
          'code', b.code, 'name', b.name, 'unit_code', u.code,
          'sections', coalesce((SELECT json_agg(json_build_object('subjectCode', s.code, 'subjectName', s.name, 'count', x.count) ORDER BY x.position)
            FROM blueprint_sections x JOIN subjects s ON s.id = x.subject_id WHERE x.blueprint_code = b.code), '[]')
        ) ORDER BY b.code) FROM blueprints b JOIN admission_units u ON u.id = b.unit_id WHERE u.institution_id = i.id AND b.is_active), '[]') AS exam_patterns
      FROM institutions i WHERE i.is_active ORDER BY i.name`);
    return { institutions: rows };
  });

  /** Public active blueprints (exam patterns) for learner roadmaps and university profiles. */
  app.get('/api/v2/catalog/blueprints', async (_req, reply) => {
    reply.header('cache-control', 'public, max-age=300');
    const { rows } = await db.query<any>(`SELECT b.code, b.name, i.code institution_code, u.code unit_code,
        coalesce((SELECT json_agg(json_build_object('subjectCode', s.code, 'subjectName', s.name, 'count', x.count) ORDER BY x.position)
          FROM blueprint_sections x JOIN subjects s ON s.id = x.subject_id WHERE x.blueprint_code = b.code), '[]') sections
      FROM blueprints b LEFT JOIN admission_units u ON u.id = b.unit_id LEFT JOIN institutions i ON i.id = u.institution_id
      WHERE b.is_active ORDER BY i.code NULLS LAST, b.code`);
    return {
      blueprints: rows.map((r) => ({ ...r, sections: typeof r.sections === 'string' ? JSON.parse(r.sections) : r.sections ?? [] })),
    };
  });

  /** Active HSC / admission batches for learner onboarding. */
  app.get('/api/v2/catalog/batches', async (_req, reply) => {
    reply.header('cache-control', 'public, max-age=3600');
    const year = new Date().getUTCFullYear();
    const batches = [year - 1, year, year + 1, year + 2].map((y) => ({
      code: `HSC_${y}`,
      label: `HSC ${y}`,
      year: y,
      isActive: true,
    }));
    return { batches };
  });

  /** Bangladesh divisions & districts for learner onboarding profile selection. */
  const BD_LOCATIONS: Record<string, string[]> = {
    Dhaka: ['Dhaka', 'Faridpur', 'Gazipur', 'Gopalganj', 'Kishoreganj', 'Madaripur', 'Manikganj', 'Munshiganj', 'Narayanganj', 'Narsingdi', 'Rajbari', 'Shariatpur', 'Tangail'],
    Chattogram: ['Bandarban', 'Brahmanbaria', 'Chandpur', 'Chattogram', 'Cumilla', 'Cox\'s Bazar', 'Feni', 'Khagrachhari', 'Lakshmipur', 'Noakhali', 'Rangamati'],
    Rajshahi: ['Bogura', 'Chapainawabganj', 'Joypurhat', 'Naogaon', 'Natore', 'Pabna', 'Rajshahi', 'Sirajganj'],
    Khulna: ['Bagerhat', 'Chuadanga', 'Jashore', 'Jhenaidah', 'Khulna', 'Kushtia', 'Magura', 'Meherpur', 'Narail', 'Satkhira'],
    Barishal: ['Barguna', 'Barishal', 'Bhola', 'Jhalokati', 'Patuakhali', 'Pirojpur'],
    Sylhet: ['Habiganj', 'Moulvibazar', 'Sunamganj', 'Sylhet'],
    Rangpur: ['Dinajpur', 'Gaibandha', 'Kurigram', 'Lalmonirhat', 'Nilphamari', 'Panchagarh', 'Rangpur', 'Thakurgaon'],
    Mymensingh: ['Jamalpur', 'Mymensingh', 'Netrokona', 'Sherpur'],
  };

  app.get('/api/v2/catalog/locations', async (req, reply) => {
    reply.header('cache-control', 'public, max-age=86400');
    const { division } = z.object({ division: z.string().trim().max(40).optional() }).parse(req.query);
    const divisions = Object.keys(BD_LOCATIONS);
    if (division) {
      const match = divisions.find((d) => d.toLowerCase() === division.toLowerCase());
      return { division: match ?? division, districts: match ? BD_LOCATIONS[match] : [], divisions };
    }
    return {
      divisions,
      districts: Object.entries(BD_LOCATIONS).flatMap(([div, dists]) => dists.map((name) => ({ name, division: div }))),
    };
  });

  app.put('/api/v2/management/catalog/institutions/:code', async (req) => {
    const me = requirePermission(req, 'blueprints', ...CATALOG_ROLES);
    const code = z.string().regex(/^[A-Za-z0-9]{2,12}$/).parse((req.params as any).code).toUpperCase();
    const b = z.object({ name: z.string().trim().min(2).max(160),
      kind: z.enum(['public_university', 'engineering', 'medical', 'private_university', 'college', 'school']),
      website: z.string().url().startsWith('https://').optional(), admissionUrl: z.string().url().startsWith('https://').optional(),
      campus: z.string().trim().max(120).optional(), isActive: z.boolean().default(true) }).parse(req.body);
    return db.tx(async (q) => {
      const { rows: [i] } = await q.query<any>(`INSERT INTO institutions (code, name, kind, website, admission_url, campus, is_active) VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, kind = EXCLUDED.kind, website = EXCLUDED.website, admission_url = EXCLUDED.admission_url,
          campus = EXCLUDED.campus, is_active = EXCLUDED.is_active, updated_at = now() RETURNING id`,
        [code, b.name, b.kind, b.website ?? null, b.admissionUrl ?? null, b.campus ?? null, b.isActive]);
      await audit(q, 'content', me.userId, 'catalog.institution_upsert', 'institution', i.id, { after: { code, ...b } });
      await emitCatalogChanged(q, i.id);
      return { id: i.id, code };
    });
  });

  app.put('/api/v2/management/catalog/institutions/:code/units/:unit', async (req) => {
    const me = requirePermission(req, 'blueprints', ...CATALOG_ROLES); const p = req.params as { code: string; unit: string };
    const unit = z.string().regex(/^[A-Za-z0-9_-]{1,12}$/).parse(p.unit).toUpperCase();
    const b = z.object({ name: z.string().trim().min(1).max(160), examFormat: z.record(z.unknown()).default({}),
      examDate: day.optional(), examDateSource: z.string().regex(OFFICIAL, 'use the official university page (.edu / .ac.bd)').optional(),
      isActive: z.boolean().default(true) }).parse(req.body);
    if (b.examDate && !b.examDateSource) throw new AppError(400, 'source_required', 'an exam date needs its official source');
    return db.tx(async (q) => {
      const id = await instId(q, p.code);
      const { rows: [u] } = await q.query<any>(`INSERT INTO admission_units (institution_id, code, name, exam_format, exam_date, exam_date_source, is_active)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (institution_id, code) DO UPDATE SET name = EXCLUDED.name, exam_format = EXCLUDED.exam_format,
          exam_date = EXCLUDED.exam_date, exam_date_source = EXCLUDED.exam_date_source, is_active = EXCLUDED.is_active RETURNING id`,
        [id, unit, b.name, JSON.stringify(b.examFormat), b.examDate ?? null, b.examDateSource ?? null, b.isActive]);
      await audit(q, 'content', me.userId, 'catalog.unit_upsert', 'admission_unit', u.id, { after: { unit, ...b } });
      await emitCatalogChanged(q, id);
      return { id: u.id, code: unit };
    });
  });

  app.put('/api/v2/management/catalog/institutions/:code/programs/:slug', async (req) => {
    const me = requirePermission(req, 'blueprints', ...CATALOG_ROLES); const { code, slug } = req.params as { code: string; slug: string };
    const b = z.object({ name: z.string().trim().min(2).max(120), degree: z.enum(['bachelor', 'diploma', 'masters']),
      track: z.enum(['engineering', 'science', 'business', 'arts', 'medical', 'law', 'other']), durationYears: z.number().min(1).max(7).optional(),
      totalCredits: z.number().int().min(1).max(300).optional(), isActive: z.boolean().default(true) }).parse(req.body);
    if (!/^[a-z0-9-]{2,60}$/.test(slug)) throw new AppError(400, 'invalid_slug', 'slug: lowercase letters, digits and dashes');
    return db.tx(async (q) => {
      const id = await instId(q, code);
      const { rows: [p] } = await q.query<any>(`INSERT INTO programs (institution_id, slug, name, degree, track, duration_years, total_credits, is_active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (institution_id, slug) DO UPDATE SET name = EXCLUDED.name, degree = EXCLUDED.degree, track = EXCLUDED.track, duration_years = EXCLUDED.duration_years,
          total_credits = EXCLUDED.total_credits, is_active = EXCLUDED.is_active, updated_at = now() RETURNING id`,
        [id, slug, b.name, b.degree, b.track, b.durationYears ?? null, b.totalCredits ?? null, b.isActive]);
      await audit(q, 'content', me.userId, 'catalog.program_upsert', 'program', p.id, { after: b });
      return { id: p.id, slug };
    });
  });

  app.put('/api/v2/management/catalog/institutions/:code/cycles', async (req) => {
    const me = requirePermission(req, 'blueprints', ...CATALOG_ROLES); const { code } = req.params as { code: string };
    const b = z.object({
      label: z.string().trim().min(3).max(40),
      semester: z.string().trim().max(40).optional(),
      applicationsOpen: day.optional(),
      applicationsClose: day.optional(),
      examDate: day.optional(),
      applicationFeePaisa: z.number().int().min(0).max(10_000_000).optional(),
      sourceUrl: z.string().url().regex(OFFICIAL, 'use the official university page (.edu / .ac.bd)'),
      requirements: z.record(z.unknown()).default({}),
      questionTypes: z.array(z.object({
        type: z.string().trim().min(1).max(40),
        count: z.number().int().min(0).max(300).optional(),
        marks: z.number().min(0).max(500).optional(),
      })).max(12).default([]),
    }).parse(req.body);
    if (b.applicationsOpen && b.applicationsClose && b.applicationsClose < b.applicationsOpen) throw new AppError(400, 'invalid_dates', 'applications close before they open');
    return db.tx(async (q) => {
      const id = await instId(q, code);
      const { rows: [c] } = await q.query<any>(`INSERT INTO admission_cycles (institution_id, label, semester, applications_open, applications_close, exam_date, application_fee_paisa, source_url, requirements, question_types, updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (institution_id, label) DO UPDATE SET semester = EXCLUDED.semester, applications_open = EXCLUDED.applications_open,
          applications_close = EXCLUDED.applications_close, exam_date = EXCLUDED.exam_date, application_fee_paisa = EXCLUDED.application_fee_paisa,
          source_url = EXCLUDED.source_url, requirements = EXCLUDED.requirements, question_types = EXCLUDED.question_types, updated_by = EXCLUDED.updated_by, updated_at = now() RETURNING id`,
        [id, b.label, b.semester ?? null, b.applicationsOpen ?? null, b.applicationsClose ?? null, b.examDate ?? null, b.applicationFeePaisa ?? null, b.sourceUrl, JSON.stringify(b.requirements), JSON.stringify(b.questionTypes), me.userId]);
      await audit(q, 'content', me.userId, 'catalog.cycle_upsert', 'admission_cycle', c.id, { after: b });
      return { id: c.id, label: b.label };
    });
  });
}
