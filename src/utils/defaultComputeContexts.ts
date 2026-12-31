// Each consumer owns a mutable copy; the shared defaults are never exposed.
export const createDefaultComputeContexts = (): string[] => [
  'CAS Formats service compute context',
  'Data Mining compute context',
  'Import 9 service compute context',
  'SAS Job Execution compute context',
  'SAS Model Manager compute context',
  'SAS Studio compute context',
  'SAS Visual Forecasting compute context'
]
