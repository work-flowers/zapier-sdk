WITH r AS (
  SELECT workflow_id, created_at, DATE(created_at, 'Asia/Singapore') AS day, est_tasks, unmatched_steps,
    IF(EXTRACT(DAY FROM DATE(created_at, 'Asia/Singapore')) >= 2,
       DATE_ADD(DATE_TRUNC(DATE(created_at, 'Asia/Singapore'), MONTH), INTERVAL 1 DAY),
       DATE_ADD(DATE_TRUNC(DATE_SUB(DATE(created_at, 'Asia/Singapore'), INTERVAL 1 MONTH), MONTH), INTERVAL 1 DAY)) AS ps
  FROM `workflowers-analytics.zapier_workflow_runs.run_task_estimate`
  WHERE DATE(created_at, 'Asia/Singapore') >= DATE_SUB(DATE_TRUNC(CURRENT_DATE('Asia/Singapore'), MONTH), INTERVAL 6 MONTH)
),
lr AS (SELECT MAX(created_at) AS last_run, DATE(MAX(created_at), 'Asia/Singapore') AS last_day FROM r),
w AS (SELECT * FROM `workflowers-analytics.zapier_workflow_runs.workflow`),
active AS (
  SELECT w.id FROM w CROSS JOIN (SELECT MAX(_fivetran_synced) AS last_sync FROM w) ls
  WHERE w.enabled AND NOT COALESCE(w._fivetran_deleted, FALSE) AND w._fivetran_synced >= TIMESTAMP_SUB(ls.last_sync, INTERVAL 1 HOUR)
),
roll AS (
  SELECT
    SUM(IF(r.day >= DATE_SUB(lr.last_day, INTERVAL 7 DAY) AND r.day < lr.last_day, r.est_tasks, 0)) / 7 AS rate7,
    SUM(IF(r.day >= DATE_SUB(lr.last_day, INTERVAL 7 DAY) AND r.day < lr.last_day AND a.id IS NOT NULL, r.est_tasks, 0)) / 7 AS rate7_active,
    SUM(IF(r.day >= DATE_SUB(lr.last_day, INTERVAL 14 DAY) AND r.day < DATE_SUB(lr.last_day, INTERVAL 7 DAY), r.est_tasks, 0)) / 7 AS rate_prev7
  FROM r CROSS JOIN lr LEFT JOIN active a ON a.id = r.workflow_id
),
p AS (
  SELECT ps,
    TIMESTAMP(DATETIME(ps), 'Asia/Singapore') AS ps_ts,
    TIMESTAMP(DATETIME(DATE_ADD(ps, INTERVAL 1 MONTH)), 'Asia/Singapore') AS pe_ts,
    SUM(est_tasks) AS tasks, COUNT(*) AS runs, SUM(unmatched_steps) AS unmatched, MIN(day) AS data_from
  FROM r GROUP BY ps
),
x AS (
  SELECT p.*, lr.last_run, roll.rate7, roll.rate7_active, roll.rate_prev7,
    lr.last_run >= p.ps_ts AND lr.last_run < p.pe_ts AS is_current,
    LEAST(lr.last_run, p.pe_ts) AS cov_end,
    GREATEST(p.ps_ts, TIMESTAMP(DATETIME(p.data_from), 'Asia/Singapore')) AS cov_start
  FROM p CROSS JOIN lr CROSS JOIN roll
),
prev AS (
  SELECT x.ps,
    (SELECT SUM(r.est_tasks) FROM r
      WHERE r.ps = DATE_SUB(x.ps, INTERVAL 1 MONTH)
        AND r.created_at < TIMESTAMP_ADD(TIMESTAMP(DATETIME(DATE_SUB(x.ps, INTERVAL 1 MONTH)), 'Asia/Singapore'),
                                         INTERVAL TIMESTAMP_DIFF(x.cov_end, x.ps_ts, SECOND) SECOND)) AS prev_same_point,
    (SELECT MIN(r.day) > DATE_SUB(x.ps, INTERVAL 1 MONTH) FROM r WHERE r.ps = DATE_SUB(x.ps, INTERVAL 1 MONTH)) AS prev_partial
  FROM x
)
SELECT
  CAST(x.ps AS STRING) AS period_start,
  CAST(DATE_SUB(DATE_ADD(x.ps, INTERVAL 1 MONTH), INTERVAL 1 DAY) AS STRING) AS period_end,
  x.is_current,
  CAST(x.data_from AS STRING) AS data_from,
  x.data_from > x.ps AS partial,
  FORMAT_TIMESTAMP('%Y-%m-%d %H:%M', x.cov_end, 'Asia/Singapore') AS data_through_tokyo,
  x.tasks, x.runs, x.unmatched AS unmatched_steps,
  ROUND(SAFE_DIVIDE(x.tasks * 1440, TIMESTAMP_DIFF(x.cov_end, x.cov_start, MINUTE)), 1) AS avg_per_day,
  IF(x.is_current, ROUND(x.rate7, 1), NULL) AS rate_7d,
  IF(x.is_current, ROUND(x.rate7_active, 1), NULL) AS rate_7d_active,
  IF(x.is_current, ROUND(x.rate_prev7, 1), NULL) AS rate_prev_7d,
  IF(x.is_current, ROUND(TIMESTAMP_DIFF(x.pe_ts, x.last_run, MINUTE) / 1440, 1), 0) AS days_left,
  IF(x.is_current, ROUND(x.tasks + x.rate7_active * TIMESTAMP_DIFF(x.pe_ts, x.last_run, MINUTE) / 1440), x.tasks) AS projected,
  prev.prev_same_point,
  prev.prev_partial
FROM x JOIN prev USING (ps)
ORDER BY x.ps DESC
LIMIT 6
