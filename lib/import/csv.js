import {createReadStream} from 'node:fs'
import {readFileBytes, scanFile} from '../services/antivirus.js'
import Papa from 'papaparse'

export async function readDataFromCsvFile(filePath, tableDefinition, throwIfNotFound = true) {
  let buffer
  try {
    buffer = await readFileBytes(createReadStream(filePath))
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error
    }

    if (throwIfNotFound) {
      throw new Error(`Le fichier ${filePath} est obligatoire.`, {cause: error})
    }

    return []
  }

  await scanFile(buffer)
  const csvContent = buffer.toString('utf8')
  const {data: inputRows} = Papa.parse(csvContent, {header: true, skipEmptyLines: true})

  if (!tableDefinition) {
    return inputRows
  }

  const outputRows = []

  for (const inputRow of inputRows) {
    const outputRow = {}

    // Parser les colonnes présentes dans le CSV
    for (const [key, value] of Object.entries(inputRow)) {
      const fieldDefinition = tableDefinition.schema[key]
      if (fieldDefinition) {
        if (fieldDefinition.drop) {
          continue
        }

        outputRow[key] = fieldDefinition.parse ? fieldDefinition.parse(value, inputRow) : value
      }
    }

    // Parser aussi les colonnes définies dans le schéma mais absentes du CSV
    for (const [key, fieldDefinition] of Object.entries(tableDefinition.schema)) {
      if (!(key in inputRow) && !fieldDefinition.drop && fieldDefinition.parse) {
        outputRow[key] = fieldDefinition.parse(undefined, inputRow)
      }
    }

    if (!tableDefinition.requiredFields || tableDefinition.requiredFields.every(field => outputRow[field] !== undefined)) {
      outputRows.push(outputRow)
    } else {
      console.warn('Dropping row because of missing required fields', outputRow)
    }
  }

  return outputRows
}

