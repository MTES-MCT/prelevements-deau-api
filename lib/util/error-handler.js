function errorHandler(err, req, res, _next) {
  if (err) {
    const statusCode = err.statusCode || 500
    const exposeError = statusCode !== 500

    const antivirusUnavailable = statusCode === 503 && err.code === 'ANTIVIRUS_UNAVAILABLE'
    if (antivirusUnavailable) {
      res.set('Retry-After', '5')
    }

    res
      .status(statusCode)
      .send({
        code: statusCode,
        ...(antivirusUnavailable && {errorCode: err.code}),
        message: exposeError ? err.message : 'Une erreur inattendue est survenue',
        validationErrors: err.details
      })

    if (statusCode === 500) {
      console.error(err)
    }
  }
}

export default errorHandler

