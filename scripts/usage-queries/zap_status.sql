WITH ids AS (
  SELECT workflow_id, ANY_VALUE(workflow_name) AS zap, MAX(created_at) AS last_run_at
  FROM `workflowers-analytics.zapier_workflow_runs.run_task_estimate`
  WHERE DATE(created_at, 'Asia/Singapore') >= DATE_SUB(DATE_TRUNC(CURRENT_DATE('Asia/Singapore'), MONTH), INTERVAL 6 MONTH)
  GROUP BY workflow_id
),
w AS (SELECT * FROM `workflowers-analytics.zapier_workflow_runs.workflow`),
ls AS (SELECT MAX(_fivetran_synced) AS last_sync FROM w)
SELECT ids.workflow_id, ids.zap,
  CASE
    WHEN w.id IS NULL OR w._fivetran_deleted OR w._fivetran_synced < TIMESTAMP_SUB(ls.last_sync, INTERVAL 1 HOUR) THEN 'deleted'
    WHEN NOT w.enabled THEN 'disabled'
    ELSE 'active'
  END AS status,
  FORMAT_TIMESTAMP('%F %H:%M', ids.last_run_at, 'Asia/Singapore') AS last_run_tokyo,
  FORMAT_TIMESTAMP('%F %H:%M', w.updated_at, 'Asia/Singapore') AS updated_tokyo,
  FORMAT_TIMESTAMP('%F %H:%M', ls.last_sync, 'Asia/Singapore') AS checked_tokyo
FROM ids CROSS JOIN ls LEFT JOIN w ON w.id = ids.workflow_id
ORDER BY status, zap
