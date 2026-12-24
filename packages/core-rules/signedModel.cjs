'use strict';

// Signed routing labels are exact IDs, never normalized for comparison.
// Exclude whitespace, controls, invisible format characters and delimiters.
function validSignedModel(id) {
    return typeof id === 'string' && /^[\p{L}\p{Nd}_.:/-]{1,128}$/u.test(id) &&
        !/\p{Default_Ignorable_Code_Point}/u.test(id);
}

module.exports = { validSignedModel };
