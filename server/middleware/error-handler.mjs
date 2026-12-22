export function notFoundApi(request, response) {
  response.status(404).json({
    error: {
      code: 'NOT_FOUND',
      message: 'API route not found',
    },
  })
}

export function errorHandler(error, _request, response, _next) {
  if (response.headersSent) return

  const candidateStatus = error?.statusCode ?? error?.status
  const status = Number.isInteger(candidateStatus) && candidateStatus >= 400
    ? candidateStatus
    : 500

  response.status(status).json({
    error: {
      code: status === 500 ? 'INTERNAL_SERVER_ERROR' : 'REQUEST_ERROR',
      message: status === 500 ? 'Internal server error' : 'Request error',
    },
  })
}
