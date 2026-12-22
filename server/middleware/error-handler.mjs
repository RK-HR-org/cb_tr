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

  const status = Number.isInteger(error?.statusCode) && error.statusCode >= 400
    ? error.statusCode
    : 500

  response.status(status).json({
    error: {
      code: status === 500 ? 'INTERNAL_SERVER_ERROR' : 'REQUEST_ERROR',
      message: status === 500 ? 'Internal server error' : 'Request error',
    },
  })
}
