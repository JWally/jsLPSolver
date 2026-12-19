/**
 * @file src/external/lpsolve/reformat.js
 * @description LP format conversion utilities
 *
 * Converts between jsLPSolver's JSON model format and the standard
 * LP file format used by lp_solve and other solvers:
 * - to_JSON: Parse LP text format into JSON model
 * - to_lpsolve: Convert JSON model to LP text format
 *
 * Supports objectives, constraints, integer/binary variables.
 */

/*global describe*/
/*global require*/
/*global module*/
/*global it*/
/*global console*/
/*global process*/
/*jshint -W083 */
/**
 * Parse LP format text into a JSON model definition.
 *
 * Supports objectives (max/min), inequality/equality constraints, integer
 * variables, binary variables, and unrestricted variables.
 *
 * @param {string|string[]} input - LP format text (string or array of lines).
 * @returns {object} JSON model definition compatible with solver.Solve().
 */
function to_JSON(input) {
    var rxo = {
            /* jshint ignore:start */
            is_blank: /^\W{0,}$/,
            is_objective: /(max|min)(imize){0,}\:/i,
            is_int: /^(?!\/\*)\W{0,}int/i,
            is_bin: /^(?!\/\*)\W{0,}bin/i,
            is_constraint: /(\>|\<){0,}\=/i,
            is_unrestricted: /^\S{0,}unrestricted/i,
            parse_lhs: /(\-|\+){0,1}\s{0,1}\d{0,}\.{0,}\d{0,}\s{0,}[A-Za-z]\S{0,}/gi,
            parse_rhs: /(\-|\+){0,1}\d{1,}\.{0,}\d{0,}\W{0,}\;{0,1}$/i,
            parse_dir: /(\>|\<){0,}\=/gi,
            parse_int: /[^\s|^\,]+/gi,
            parse_bin: /[^\s|^\,]+/gi,
            get_num: /(\-|\+){0,1}(\W|^)\d+\.{0,1}\d{0,}/g,
            get_word: /[A-Za-z].*/,
            /* jshint ignore:end */
        },
        model = {
            opType: "",
            optimize: "_obj",
            constraints: {},
            variables: {},
        },
        constraints = {
            ">=": "min",
            "<=": "max",
            "=": "equal",
        },
        tmp = "",
        tst = 0,
        ary = null,
        hldr = "",
        hldr2 = "",
        constraint = "",
        rhs = 0;

    // Handle input if its coming
    // to us as a hard string
    // instead of as an array of
    // strings
    if (typeof input === "string") {
        input = input.split("\n");
    }

    // Start iterating over the rows
    // to see what all we have
    for (var i = 0; i < input.length; i++) {
        constraint = "__" + i;

        // Get the string we're working with
        tmp = input[i];

        // Set the test = 0
        tst = 0;

        // Reset the array
        ary = null;

        // Test to see if we're the objective
        if (rxo.is_objective.test(tmp)) {
            // Set up in model the opType
            model.opType = tmp.match(/(max|min)/gi)[0];

            // Pull apart lhs
            ary = tmp
                .match(rxo.parse_lhs)
                .map(function (d) {
                    return d.replace(/\s+/, "");
                })
                .slice(1);

            // *** STEP 1 *** ///
            // Get the variables out
            ary.forEach(function (d) {
                // Get the number if its there
                hldr = d.match(rxo.get_num);

                // If it isn't a number, it might
                // be a standalone variable
                if (hldr === null) {
                    if (d.substr(0, 1) === "-") {
                        hldr = -1;
                    } else {
                        hldr = 1;
                    }
                } else {
                    hldr = hldr[0];
                }

                hldr = parseFloat(hldr);

                // Get the variable type
                hldr2 = d.match(rxo.get_word)[0].replace(/\;$/, "");

                // Make sure the variable is in the model
                model.variables[hldr2] = model.variables[hldr2] || {};
                model.variables[hldr2]._obj = hldr;
            });
            ////////////////////////////////////
        } else if (rxo.is_int.test(tmp)) {
            // Get the array of ints
            ary = tmp.match(rxo.parse_int).slice(1);

            // Since we have an int, our model should too
            model.ints = model.ints || {};

            ary.forEach(function (d) {
                d = d.replace(";", "");
                model.ints[d] = 1;
            });
            ////////////////////////////////////
        } else if (rxo.is_bin.test(tmp)) {
            // Get the array of bins
            ary = tmp.match(rxo.parse_bin).slice(1);

            // Since we have an binary, our model should too
            model.binaries = model.binaries || {};

            ary.forEach(function (d) {
                d = d.replace(";", "");
                model.binaries[d] = 1;
            });
            ////////////////////////////////////
        } else if (rxo.is_constraint.test(tmp)) {
            var separatorIndex = tmp.indexOf(":");
            var constraintExpression = separatorIndex === -1 ? tmp : tmp.slice(separatorIndex + 1);

            // Pull apart lhs
            ary = constraintExpression.match(rxo.parse_lhs).map(function (d) {
                return d.replace(/\s+/, "");
            });

            // *** STEP 1 *** ///
            // Get the variables out
            ary.forEach(function (d) {
                // Get the number if its there
                hldr = d.match(rxo.get_num);

                if (hldr === null) {
                    if (d.substr(0, 1) === "-") {
                        hldr = -1;
                    } else {
                        hldr = 1;
                    }
                } else {
                    hldr = hldr[0];
                }

                hldr = parseFloat(hldr);

                // Get the variable name
                hldr2 = d.match(rxo.get_word)[0];

                // Make sure the variable is in the model
                model.variables[hldr2] = model.variables[hldr2] || {};
                model.variables[hldr2][constraint] = hldr;
            });

            // *** STEP 2 *** ///
            // Get the RHS out
            rhs = parseFloat(tmp.match(rxo.parse_rhs)[0]);

            // *** STEP 3 *** ///
            // Get the Constrainer out
            tmp = constraints[tmp.match(rxo.parse_dir)[0]];
            model.constraints[constraint] = model.constraints[constraint] || {};
            model.constraints[constraint][tmp] = rhs;
            ////////////////////////////////////
        } else if (rxo.is_unrestricted.test(tmp)) {
            // Get the array of unrestricted
            ary = tmp.match(rxo.parse_int).slice(1);

            // Since we have an int, our model should too
            model.unrestricted = model.unrestricted || {};

            ary.forEach(function (d) {
                d = d.replace(";", "");
                model.unrestricted[d] = 1;
            });
        }
    }
    return model;
}

/**
 * Convert a JSON model definition to LP format text.
 *
 * Generates the objective line, constraint lines (with proper <=, >=, = operators),
 * integer/binary variable declarations, and unrestricted variable declarations.
 *
 * @param {object} model - The JSON model definition.
 * @returns {string} LP format text suitable for lp_solve.
 * @throws {Error} If model is null/undefined.
 */
function from_JSON(model) {
    // Make sure we at least have a model
    if (!model) {
        throw new Error("Solver requires a model to operate on");
    }

    var output = "",
        ary = [],
        norm = 1,
        row = 0,
        lookup = {
            max: "<=",
            min: ">=",
            equal: "=",
        },
        rxClean = new RegExp("[^A-Za-z0-9_\[\{\}\/\.\&\#\$\%\~\'\@\^]", "gi");

    // Build the objective statement

    if (model.opType) {
        output += model.opType + ":";

        // Iterate over the variables
        for (var x in model.variables) {
            // Give each variable a self of 1 unless
            // it exists already
            model.variables[x][x] = model.variables[x][x] ? model.variables[x][x] : 1;

            // Does our objective exist here?
            if (model.variables[x][model.optimize]) {
                output += " " + model.variables[x][model.optimize] + " " + x.replace(rxClean, "_");
            }
        }
    } else {
        output += "max:";
    }

    // Add some closure to our line thing
    output += ";\n\n";

    // And now... to iterate over the constraints
    for (var xx in model.constraints) {
        for (var y in model.constraints[xx]) {
            if (typeof lookup[y] !== "undefined") {
                // Label every row: lp_solve reads an unlabelled
                // single-variable row as a bound, which a later
                // bin/int declaration would then reset.
                output += "R" + ++row + ":";
                for (var z in model.variables) {
                    // Does our Constraint exist here?
                    if (typeof model.variables[z][xx] !== "undefined") {
                        output += " " + model.variables[z][xx] + " " + z.replace(rxClean, "_");
                    }
                }
                // Add the constraint type and value...

                output += " " + lookup[y] + " " + model.constraints[xx][y];
                output += ";\n";
            }
        }
    }

    // Are there any ints?
    if (model.ints) {
        output += "\n\n";
        for (var xxx in model.ints) {
            if (!model.ints[xxx]) continue;
            output += "int " + xxx.replace(rxClean, "_") + ";\n";
        }
    }

    // Are there any binaries?
    if (model.binaries) {
        output += "\n\n";
        for (var xxxxx in model.binaries) {
            if (!model.binaries[xxxxx]) continue;
            output += "bin " + xxxxx.replace(rxClean, "_") + ";\n";
        }
    }

    // Are there any unrestricted?
    if (model.unrestricted) {
        output += "\n\n";
        for (var xxxx in model.unrestricted) {
            if (!model.unrestricted[xxxx]) continue;
            output += "unrestricted " + xxxx.replace(rxClean, "_") + ";\n";
        }
    }

    // And kick the string back
    return output;
}

/**
 * Auto-detect conversion direction based on input type.
 *
 * If the input has a `length` property (string or array), it's treated as
 * LP format text and converted to JSON. Otherwise, it's treated as a JSON
 * model and converted to LP format text.
 *
 * @param {object|string|string[]} model - LP format input or JSON model.
 * @returns {object|string} JSON model or LP format text.
 */
module.exports = function (model) {
    if (model.length) {
        return to_JSON(model);
    } else {
        return from_JSON(model);
    }
};
