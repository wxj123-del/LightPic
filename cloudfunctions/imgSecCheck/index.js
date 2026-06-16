const cloud = require('wx-server-sdk')

cloud.init({
  env: cloud.DYNAMIC_CURRENT_ENV
})

// 内容安全检测云函数
exports.main = async (event, context) => {
  const { fileID } = event
  
  if (!fileID) {
    return {
      success: false,
      message: '缺少 fileID 参数'
    }
  }
  
  try {
    // 调用微信安全内容检测 API
    const result = await cloud.openapi.security.imgSecCheck({
      media: {
        contentType: 'image/jpeg',
        value: await cloud.downloadFile({
          fileID: fileID
        }).then(res => res.fileContent)
      }
    })
    
    // result.errCode 为 0 表示通过检测
    // 87014 表示内容含有违法违规
    if (result.errCode === 0) {
      return {
        success: true,
        message: '内容安全，检测通过',
        result: result
      }
    } else if (result.errCode === 87014) {
      return {
        success: false,
        message: '图片包含违规内容，请更换图片',
        result: result
      }
    } else {
      return {
        success: false,
        message: '检测失败：' + result.errMsg,
        result: result
      }
    }
  } catch (err) {
    console.error('安全检测失败:', err)
    return {
      success: false,
      message: '检测服务异常，请稍后重试',
      error: err.message
    }
  }
}
